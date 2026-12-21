// P14-R1：主循环唤醒门控（单槽合并/优先级/过期丢弃/冷却/manual 直投）。
import assert from 'node:assert/strict';
import { createMainWakeGate, wakeReasonPriority, WAKE_REASONS } from '../src/subsystems/main-wake.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const t0 = 1_800_000_000_000;

// 优先级表
ok(wakeReasonPriority('manual') > wakeReasonPriority('command'), 'manual 高于 command');
ok(wakeReasonPriority('command') > wakeReasonPriority('resume'), 'command 高于 resume');
ok(wakeReasonPriority('nope') === 0, '未知理由优先级 0');
ok(WAKE_REASONS.includes('handoff') && WAKE_REASONS.includes('watchdog'), '理由表含 handoff/watchdog');

// 空门控
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  ok(gate.decide({ now: t0 }).action === 'idle', '没有唤醒时 idle');
  ok(gate.snapshot().pending === null, '空快照 pending=null');
}

// 合并：不新增槽位，理由升级，queuedAt 保留最早
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.enqueue({ reason: 'tick', detail: 'A', at: t0 });
  const merged = gate.enqueue({ reason: 'command', detail: 'B', at: t0 + 5000 });
  ok(merged.reason === 'command', '合并后理由升级为 command');
  ok(merged.detail === 'B', '更高优先级带自己的 detail');
  ok(merged.reasons.join(',') === 'tick,command', '合并后 reasons 全留');
  ok(merged.queuedAt === t0, 'queuedAt 保留最早（过期按首次算）');
  ok(merged.lastAt === t0 + 5000, 'lastAt 记最新');
  ok(merged.merged === 1, 'merged 计数 +1');
  const reversed = gate.enqueue({ reason: 'tick', detail: 'C', at: t0 + 6000 });
  ok(reversed.reason === 'command', '低优先级不覆盖高优先级');
  ok(reversed.detail === 'B', '低优先级不覆盖已有 detail');
}

// 正常投递 + 冷却
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.enqueue({ reason: 'command', detail: 'x', at: t0 });
  const first = gate.decide({ now: t0 });
  ok(first.action === 'deliver', '空闲时首次投递');
  gate.markDelivered({ at: t0, reason: 'command' });
  const taken = gate.take();
  ok(taken && taken.reason === 'command', 'take 返回并清空');
  gate.enqueue({ reason: 'memory', detail: 'y', at: t0 + 1000 });
  const cooling = gate.decide({ now: t0 + 1000 });
  ok(cooling.action === 'wait' && cooling.reason === 'coalesce', '冷却期内等待');
  ok(cooling.retryInMs === 59000, 'retryInMs 剩余冷却', String(cooling.retryInMs));
  const later = gate.decide({ now: t0 + 61000 });
  ok(later.action === 'deliver', '冷却结束可投递');
}

// manual 不受冷却限制；force 也直投
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.markDelivered({ at: t0, reason: 'tick' });
  gate.enqueue({ reason: 'manual', detail: '叫醒', at: t0 + 1000 });
  const manual = gate.decide({ now: t0 + 1000 });
  ok(manual.action === 'deliver' && manual.bypass === 'manual', 'manual 不受冷却限制');
  gate.take();
  gate.enqueue({ reason: 'command', detail: 'z', at: t0 + 2000 });
  const forced = gate.decide({ now: t0 + 2000, force: true });
  ok(forced.action === 'deliver' && forced.bypass === 'force', 'force 可绕过冷却');
}

// 等待中只 poke；忙时等待；忙超时丢弃
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.enqueue({ reason: 'command', at: t0 });
  const poke = gate.decide({ now: t0 + 1000, waiting: true });
  ok(poke.action === 'poke', 'wait 中只 poke');
  const busy = gate.decide({ now: t0 + 1000, turnActive: true });
  ok(busy.action === 'wait' && busy.reason === 'turn-active', '忙时等待，不投递');
  const stale = gate.decide({ now: t0 + 180001, turnActive: true });
  ok(stale.action === 'drop' && stale.reason === 'stale', '忙太久也丢弃过期唤醒');
}

// 空闲但过期
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.enqueue({ reason: 'tick', at: t0 });
  const drop = gate.decide({ now: t0 + 200000 });
  ok(drop.action === 'drop' && drop.reason === 'stale', '空闲时过期丢弃');
}

// manual 的过期窗口是普通唤醒的 10 倍
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  gate.enqueue({ reason: 'manual', at: t0 });
  const tenMinutes = gate.decide({ now: t0 + 600000, turnActive: true });
  ok(tenMinutes.action === 'wait', 'manual 在忙时 10 分钟不丢');
  const tooLate = gate.decide({ now: t0 + 1800001, turnActive: false });
  ok(tooLate.action === 'drop' && tooLate.reason === 'stale', 'manual 超过 10×stale 也丢弃');
}

// 预算阻塞
{
  const gate = createMainWakeGate();
  gate.enqueue({ reason: 'command', at: t0 });
  const drop = gate.decide({ now: t0, blocked: 'budget' });
  ok(drop.action === 'drop' && drop.reason === 'blocked', '额度阻塞时丢弃（不硬投）');
}

// configure 动态改冷却/过期
{
  const gate = createMainWakeGate({ coalesceMs: 60000, staleMs: 180000 });
  const applied = gate.configure({ coalesceMs: 10000, staleMs: 120000 });
  ok(applied.coalesceMs === 10000 && applied.staleMs === 120000, 'configure 生效');
  gate.configure({ coalesceMs: 5000, staleMs: 1000 });
  ok(gate.snapshot().settings.staleMs === 60000, 'staleMs 不低于 60 秒');
}

// reset 清空
{
  const gate = createMainWakeGate();
  gate.enqueue({ reason: 'tick', at: t0 });
  gate.markDelivered({ at: t0, reason: 'tick' });
  gate.reset();
  const snap = gate.snapshot();
  ok(snap.pending === null && snap.lastDeliveredAt === 0, 'reset 清空槽位与投递时间');
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-main-wake-coalesce 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-main-wake-coalesce 通过');
