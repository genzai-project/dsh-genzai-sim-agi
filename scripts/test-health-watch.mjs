#!/usr/bin/env node
/**
 * test-health-watch.mjs —— P60-R3 看护与告警：三层「绝不自动拉起」断言 + 状态机用例。
 *
 * 为什么这么写（R2 规格 1.10）：光看测试绿不能证明「将来不会长出自愈」。
 *   第①层 静态：两个 health-watch 文件里不许出现拉起/执行类符号（去字符串字面量后扫描）；
 *   第②层 接口：纯逻辑模块导出里没有动词；宿主薄壳的实例 API 只能是 tick/start/stop/snapshot；
 *   第③层 行为：注入 spawn 探子，全断 20 轮后它一次都不许被调用，且 down 只报 1 条。
 *
 * 状态机用例（R2 规格 1.6）：
 *   · 连续 3 次失败才报 down（第 1、2 次不报）；
 *   · 同一个 down 10 分钟内不重发；
 *   · 断满 60 分钟只多一条 probe-degraded（且只升级一次）；
 *   · 恢复发 probe-restored（L1）并用 ackByDedupe 消掉 down；
 *   · 从没连上（never-up）每个进程只一条，不重复、不升级；
 *   · 桥接断时不单独报 snowluma（父级优先）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as pure from '../src/health-watch.js';
import { createHealthWatch } from '../plugins/dsh-genzai-sim-agi/lib/health-watch.js';
import { createMiscHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/misc.js';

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

const ROOT = path.resolve('.');
const PURE = path.join(ROOT, 'src/health-watch.js');
const SHELL = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/health-watch.js');
const read = (file) => fs.readFileSync(file, 'utf8');

// ── 第①层：静态禁令（去掉字符串字面量再扫，避免「文案里提到 launcher.bat」被误判）──
const stripStrings = (src) => String(src)
  .replace(/`(?:\\.|[^`\\])*`/g, '``')
  .replace(/'(?:\\.|[^'\\])*'/g, "''")
  .replace(/"(?:\\.|[^"\\])*"/g, '""');

const BANNED_SYMBOL = /(startBridge|restartBridge|stopBridge|startScheduler|startSnowluma|launchSnowluma|child_process|execFile|execSync|spawn\s*\()/;

await test('静态：src/health-watch.js 没有拉起/执行类符号', () => {
  assert.equal(BANNED_SYMBOL.test(stripStrings(read(PURE))), false);
  assert.equal(/node:child_process/.test(read(PURE)), false);
});
await test('静态：lib/health-watch.js 没有拉起/执行类符号', () => {
  const src = read(SHELL);
  assert.equal(BANNED_SYMBOL.test(stripStrings(src)), false);
  assert.equal(/node:child_process/.test(src), false);
});
await test('静态：宿主薄壳的探针只碰端口与 /api/status，不 import 启动器', () => {
  const src = read(SHELL);
  assert.equal(/from\s+['"]\.\/services\/bridge-launcher\.js['"]/.test(src), false, '不许 import 启动器');
  assert.ok(src.includes("from './bridge.js'"), '按设计复用 bridge.js 的 portOpen/status');
});

// ── 第②层：接口（导出里没有动词；实例只有四个允许的名字）──────────────
await test('接口：纯逻辑模块导出没有动词（start/launch/restart/exec/spawn/kill）', () => {
  const verbs = Object.keys(pure).filter((key) => /start|launch|restart|exec|spawn|kill/i.test(key));
  assert.deepEqual(verbs, []);
  for (const name of ['DEFAULT_HEALTH', 'normalizeHealthConfig', 'buildProbePlan', 'evaluateProbes', 'describeEvent', 'healthTargetLabel']) {
    assert.equal(typeof pure[name] !== 'undefined', true, `缺少导出 ${name}`);
  }
});

/** 造一个只记录不落盘的 gateEvents + 可控时钟/探针的 watch。 */
function makeHarness({ status, ports, config, mobile = null, clock, existing = [] }) {
  const records = [];
  const acks = [];
  const broadcasts = [];
  const clockRef = { at: clock ?? Date.UTC(2026, 11, 9, 0, 0, 0) };
  const gateEvents = {
    record(event) { records.push(event); return event; },
    ackByDedupe(key) { acks.push(key); return []; },
    // `existing` 模拟「上一个进程已经写进 gate-events.jsonl 的行」（跨进程去重用）。
    list() { return { events: [...existing, ...records], counts: {} }; },
  };
  let spawnCalls = 0;
  const watch = createHealthWatch({
    gateEvents,
    log: () => {},
    readConfig: () => config,
    bridgeStatus: async () => status(),
    portOpen: async (port) => ports(port) === true,
    lockPid: () => null,
    mobileService: () => mobile,
    now: () => clockRef.at,
    // 不真的起定时器（测试手动 tick）
    setTimeout: () => ({ unref() {} }),
    setInterval: () => ({ unref() {} }),
    clearTimeout: () => {},
    clearInterval: () => {},
    firstDelayMs: 0,
    intervalMs: 60_000,
    spawn: () => { spawnCalls += 1; },
  });
  return { watch, records, acks, broadcasts, clockRef, spawnCalls: () => spawnCalls };
}

const BASE_CONFIG = {
  consolePort: 3100,
  subsystems: { main: { enabled: true } },
  snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' },
  mobile: { enabled: false, port: 3199 },
  health: {},
};
const baseStatus = (snowluma) => () => ({
  ok: true, running: true, port: 3100, snowluma: snowluma ?? { everConnected: true },
});

/** 推进 N 轮，每轮 +60 秒。 */
async function ticks(h, n, stepMs = 60_000) {
  for (let i = 0; i < n; i += 1) {
    h.clockRef.at += stepMs;
    await h.watch.tick();
  }
}

const countBy = (records, event) => records.filter((row) => row.event === event).length;

await test('接口：宿主薄壳的实例 API 只有 tick/start/stop/snapshot（没有启动进程的入口）', () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => true, config: BASE_CONFIG });
  assert.deepEqual(Object.keys(h.watch).sort(), ['snapshot', 'start', 'stop', 'tick']);
  assert.deepEqual(
    Object.keys(h.watch).filter((key) => /launch|restart|exec|spawn|kill|run/i.test(key)),
    [],
  );
});

// ── 第③层 + 状态机：桥接/端口全断 20 轮 ────────────────────────────────
await test('行为：全断 20 轮只报 down 1 条，spawn 探子 0 调用', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 20);
  const downHttp = h.records.filter((row) => row.event === 'probe-down' && String(row.dedupeKey).includes('snowluma-http'));
  assert.equal(downHttp.length, 1, `snowluma-http down 应只有 1 条，实际 ${downHttp.length}`);
  assert.equal(downHttp[0].level, 'L2');
  assert.equal(downHttp[0].gate, 'health');
  assert.equal(h.spawnCalls(), 0, 'spawn 探子一次都不许被调用（不许自愈）');
});

await test('状态机：连续 3 次失败才报 down（1、2 次不报）', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 1);
  assert.equal(countBy(h.records, 'probe-down'), 0, '第 1 次失败不报');
  await ticks(h, 1);
  assert.equal(countBy(h.records, 'probe-down'), 0, '第 2 次失败不报');
  await ticks(h, 1);
  assert.equal(countBy(h.records, 'probe-down'), 2, '第 3 次失败才报（http + ws 各 1）');
});

await test('状态机：同一个 down 10 分钟内不重发', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 3);
  const first = countBy(h.records, 'probe-down');
  await ticks(h, 10); // +10 分钟，仍在 60 分钟升级窗口内
  assert.equal(countBy(h.records, 'probe-down'), first, '10 分钟内不许重发 down');
  assert.equal(countBy(h.records, 'probe-degraded'), 0, '没到 60 分钟不升级');
});

await test('状态机：断满 60 分钟只升级一条 probe-degraded（每个目标一次）', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 3);
  await ticks(h, 60); // 累计 63 分钟
  assert.equal(countBy(h.records, 'probe-degraded'), 2, 'http/ws 各升级一次');
  const degraded = h.records.find((row) => row.event === 'probe-degraded');
  assert.equal(degraded.level, 'L2');
  assert.ok(degraded.evidence.downMinutes >= 60, `文案里要带断线分钟数，实际 ${degraded.evidence.downMinutes}`);
  await ticks(h, 120);
  assert.equal(countBy(h.records, 'probe-degraded'), 2, '升级只发一次，不是每轮');
});

await test('状态机：恢复发 probe-restored（L1）并 ackByDedupe 掉 down', async () => {
  let up = false;
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => up, config: BASE_CONFIG });
  await ticks(h, 3);
  assert.equal(countBy(h.records, 'probe-down'), 2);
  up = true;
  await ticks(h, 1);
  const restored = h.records.filter((row) => row.event === 'probe-restored');
  assert.equal(restored.length, 2, '两个探针各一条恢复事件');
  assert.equal(restored[0].level, 'L1');
  assert.ok(h.acks.includes('health:snowluma-http:3000:down'), `恢复要消警，实际 ${h.acks.join(',')}`);
  assert.ok(h.acks.includes('health:snowluma-ws:3001:down'));
  assert.equal(countBy(h.records, 'probe-down'), 2, '恢复不产生 down');
});

await test('状态机：never-up 每个进程只一条，不重复不升级', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: false }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 20);
  assert.equal(countBy(h.records, 'probe-never-up'), 1, '只一条黄色提示');
  assert.equal(countBy(h.records, 'probe-down'), 0, 'never-up 不算断线');
  assert.equal(countBy(h.records, 'probe-degraded'), 0, 'never-up 不升级');
  assert.equal(h.records[0].level, 'L1');
  assert.equal(h.records[0].subject.target, 'snowluma:3000+3001');
});

// P60-R16：`prev` 是进程内状态，DSH 每次重启都从 {} 开始 → 同一个 never-up 会再记一条。
// 修法：事件中心已有同 dedupeKey 的未确认事件就跳过；主人 ack 过之后允许再记。
await test('跨进程：已有未确认的 probe-never-up 不再记（DSH 重启不再多一条）', async () => {
  const existing = [{ dedupeKey: 'health:snowluma:3000+3001:never-up', ack: false }];
  const h = makeHarness({ status: baseStatus({ everConnected: false }), ports: () => false, config: BASE_CONFIG, existing });
  await ticks(h, 3);
  assert.equal(countBy(h.records, 'probe-never-up'), 0, '已有未确认的 never-up，不许再记一条');
  assert.equal(h.watch.snapshot().skippedNeverUp, 1, '跨进程去重要在 snapshot 留下跳过计数');
  existing[0].ack = true; // 主人在事件中心点过「知道了」
  const h2 = makeHarness({ status: baseStatus({ everConnected: false }), ports: () => false, config: BASE_CONFIG, existing });
  await ticks(h2, 3);
  assert.equal(countBy(h2.records, 'probe-never-up'), 1, '确认过之后，新进程允许再记一条');
});

await test('状态机：桥接断时不单独报 snowluma（父级优先）', async () => {
  const h = makeHarness({
    status: () => ({ ok: false, running: false, port: 3100, snowluma: { everConnected: true } }),
    ports: () => false,
    config: BASE_CONFIG,
  });
  await ticks(h, 5);
  const bridgeDown = h.records.filter((row) => row.event === 'probe-down' && String(row.dedupeKey).startsWith('health:bridge:'));
  assert.equal(bridgeDown.length, 1, '桥接 down 一条');
  const snow = h.records.filter((row) => String(row.dedupeKey).includes('snowluma'));
  assert.deepEqual(snow, [], '父级断了，snowluma 一条都不许报');
});

await test('状态机：恢复后 10 分钟内再断不重发，超过 10 分钟才报（抖动去重）', () => {
  const one = fakePlan('snowluma-http:3000');
  const cfg = { health: { repeatMs: 600_000, escalateMs: 3_600_000 } };
  let at = 1_000_000;
  let state = {};
  // 先制造一次 down（连续 3 次）+ 恢复
  for (let i = 0; i < 3; i += 1) state = pure.evaluateProbes(state, [{ ...one, kind: 'down' }], cfg, at += 60_000).next;
  assert.equal(state['snowluma-http:3000'].state, 'down');
  const restored = pure.evaluateProbes(state, [{ ...one, kind: 'ok' }], cfg, at += 60_000);
  assert.equal(restored.events.filter((e) => e.event === 'probe-restored').length, 1);
  assert.equal(restored.events.filter((e) => e.type === 'clear').length, 1);
  // 恢复后 5 分钟内又断 3 次：只记状态，不重发（离上次事件不足 10 分钟）
  let s2 = restored.next;
  const out2 = [];
  for (let i = 0; i < 3; i += 1) {
    const step = pure.evaluateProbes(s2, [{ ...one, kind: 'down' }], cfg, at += 60_000);
    s2 = step.next;
    out2.push(...step.events);
  }
  assert.equal(out2.filter((e) => e.event === 'probe-down').length, 0, '10 分钟内再断不重发');
  assert.equal(s2['snowluma-http:3000'].state, 'watch', '被节流的 down 只挂起，不丢弃');
  // 继续断，等窗口过去（>10 分钟）：允许报一条
  const out3 = [];
  for (let i = 0; i < 10; i += 1) {
    const step = pure.evaluateProbes(s2, [{ ...one, kind: 'down' }], cfg, at += 60_000);
    s2 = step.next;
    out3.push(...step.events);
  }
  assert.equal(out3.filter((e) => e.event === 'probe-down').length, 1, '窗口过去后补报一条（不是永远静默）');
});

function fakePlan(target) {
  return {
    id: target.split(':')[0], target, expected: true, actual: false, kind: 'down',
  };
}

await test('状态机：手机网关只在 mobile.enabled 时探/报', async () => {
  const cfg = { ...BASE_CONFIG, mobile: { enabled: true, port: 3199 } };
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: (port) => port !== 3199, config: cfg });
  await ticks(h, 3);
  const mobileDown = h.records.filter((row) => String(row.dedupeKey).includes('mobile-gateway'));
  assert.equal(mobileDown.length, 1, '手机网关断一条');
  // 关闭时：一条都不报
  const h2 = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h2, 3);
  assert.equal(h2.records.filter((row) => String(row.dedupeKey).includes('mobile-gateway')).length, 0, '关着不告警');
});

await test('手机横幅：开启且在线设备 > 0 时推一次 action=health；失败不影响探针', async () => {
  const sent = [];
  const mobile = {
    onlineDevices: () => ['dev-1'],
    broadcast: async (payload) => { sent.push(payload); return { ok: true, delivered: ['dev-1'], failed: [] }; },
  };
  const cfg = { ...BASE_CONFIG, mobile: { enabled: true, port: 3199 } };
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: (port) => port !== 3199, config: cfg, mobile });
  await ticks(h, 3);
  assert.equal(sent.length, 1, `手机横幅应推 1 条，实际 ${sent.length}`);
  assert.equal(sent[0].action, 'health');
  assert.ok(sent[0].title && sent[0].text, '横幅要有标题和下一步');
  assert.equal(sent[0].level, 'down');

  // 推送抛错：探针照常推进（状态机不受影响）
  const broken = { onlineDevices: () => ['dev-1'], broadcast: async () => { throw new Error('坏了'); } };
  const h3 = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: cfg, mobile: broken });
  await ticks(h3, 4);
  assert.equal(countBy(h3.records, 'probe-down') >= 1, true, '推送失败不影响事件写入');
});

await test('文案（1.7 表）：标题与下一步是人话，不出现「已自动重启」这类承诺', () => {
  const bridgeDown = pure.describeEvent({ event: 'probe-down', subject: { target: 'bridge:3100' }, minutes: 3 });
  assert.ok(bridgeDown.title.includes('桥接'), bridgeDown.title);
  assert.ok(bridgeDown.text.includes('不会自己拉起'), bridgeDown.text);
  const never = pure.describeEvent({ event: 'probe-never-up', subject: { target: 'snowluma:3000+3001' } });
  assert.ok(never.text.includes('launcher.bat'), never.text);
  const snowDown = pure.describeEvent({ event: 'probe-down', subject: { target: 'snowluma-http:3000' }, minutes: 3 });
  assert.ok(snowDown.title.includes('已断 3 分钟'), snowDown.title);
  const mobileDown = pure.describeEvent({ event: 'probe-down', subject: { target: 'mobile-gateway:3199' }, minutes: 2 });
  assert.ok(mobileDown.title.includes('3199'), mobileDown.title);
  const restored = pure.describeEvent({ event: 'probe-restored', subject: { target: 'bridge:3100' } });
  assert.ok(restored.title.includes('已恢复'), restored.title);
  const wake = pure.describeEvent({ event: 'wake-suspended' });
  assert.ok(wake.title.includes('自动唤醒'), wake.title);
  for (const copy of [bridgeDown, never, snowDown, mobileDown, restored, wake]) {
    assert.equal(/自动重启|自动启动|已为你启动/.test(`${copy.title}${copy.text}`), false, '文案不能承诺自愈');
  }
});

await test('参数：health.* 归一（越界钳制 / enabled 默认开）', () => {
  const cfg = pure.normalizeHealthConfig({ probeMs: 1, repeatMs: 99999999, escalateMs: -5, quietMs: 'x' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.probeMs, 10_000);
  assert.equal(cfg.repeatMs, 86_400_000);
  assert.equal(cfg.escalateMs, 600_000);
  assert.equal(cfg.quietMs, 600_000);
  assert.equal(pure.normalizeHealthConfig({ enabled: false }).enabled, false);
  assert.equal(pure.normalizeHealthConfig({}).probeMs, 60_000);
});

await test('看护事件全是 gate=health（复用闸门事件中心，不新建存储）', async () => {
  const h = makeHarness({ status: baseStatus({ everConnected: true }), ports: () => false, config: BASE_CONFIG });
  await ticks(h, 3);
  assert.ok(h.records.length >= 2);
  assert.deepEqual([...new Set(h.records.map((row) => row.gate))], ['health']);
});

await test('/api/health-events：只回 gate=health 的行；POST 只转发 ack（不产生新事件）', async () => {
  const rows = [
    { id: 'h1', gate: 'health', level: 'L2', event: 'probe-down', at: '2026-12-09T00:00:00.000Z', ack: false },
    { id: 's1', gate: 'snowluma', level: 'L2', event: 'send-channel-down', at: '2026-12-09T00:01:00.000Z', ack: false },
    { id: 'h2', gate: 'health', level: 'L1', event: 'probe-restored', at: '2026-12-09T00:02:00.000Z', ack: false },
  ];
  const acked = [];
  const recorded = [];
  const gateEvents = {
    list: ({ limit, includeAcked }) => ({
      events: rows.filter((row) => includeAcked !== false || !row.ack).slice(0, limit),
      counts: {},
    }),
    ack: (ids, all) => { acked.push({ ids, all }); return { acked: ids.length }; },
    ackByDedupe: (key) => { acked.push({ dedupeKey: key }); return []; },
    record: (event) => { recorded.push(event); return event; },
  };
  const make = (body) => createMiscHandlers({
    json: (res, status, data) => { res.status = status; res.body = data; },
    readBody: async () => body,
    readDefaults: () => ({}),
    preferenceScan: async () => {},
    scanPluginCompatibility: () => ({ issues: [] }),
    gateEvents,
    QQBOT_ROOT: process.cwd(),
    fs,
    path,
    explainText: () => ({}),
  });
  const handlers = make('{}');
  const res = {};
  await handlers.healthEvents({ method: 'GET' }, res, new URL('http://127.0.0.1/x/api/health-events?limit=5&includeAcked=0'));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.events.length, 2, `只回 health 的 2 条，实际 ${res.body.events.length}`);
  assert.ok(res.body.events.every((row) => row.gate === 'health'));
  assert.equal(res.body.events.length === 2 && res.body.events[0].id, 'h1', '按时间倒序先给最新');
  assert.equal(res.body.counts.L2, 1);
  assert.equal(recorded.length, 0, 'GET 不许写事件');

  const post = make(JSON.stringify({ ids: ['h1'] }));
  const res2 = {};
  await post.healthEvents({ method: 'POST' }, res2, new URL('http://127.0.0.1/x/api/health-events'));
  assert.equal(res2.body.ok, true);
  assert.deepEqual(acked, [{ ids: ['h1'], all: false }], 'POST 把 ids 原样转 ack');
  assert.equal(recorded.length, 0, 'POST 不许产生新事件');

  const byDedupe = make(JSON.stringify({ dedupeKey: 'health:bridge:3100:down' }));
  const res3 = {};
  await byDedupe.healthEvents({ method: 'POST' }, res3, new URL('http://127.0.0.1/x/api/health-events'));
  assert.deepEqual(acked.at(-1), { dedupeKey: 'health:bridge:3100:down' }, 'dedupeKey 走 ackByDedupe');
});

console.log(`\n${failures === 0 ? '✅' : '❌'} test-health-watch：${results.length - failures}/${results.length} 通过`);
if (failures) process.exit(1);