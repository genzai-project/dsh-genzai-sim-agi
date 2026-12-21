// P45-R2：紧凑心跳 + 2 小时软上限 + turn-stopping 续命判定（纯逻辑）。
import {
  buildHeartbeatText, noteHeartbeat, softTurnLimitDecision, shouldKeepAlive, DEFAULT_KERNEL_STATE,
} from '../src/subsystems/kernel.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const now = 1_800_000_000_000;
const text = buildHeartbeatText({
  now,
  phase: 'waiting',
  turnStartedAt: now - 12 * 60000,
  heartbeatMs: 300000,
  commands: [{ id: 'c1', state: 'running' }, { id: 'c2', state: 'planned' }, { id: 'c3', state: 'done' }],
  unread: 3,
  lastResult: 'c2 planned',
  contextTokens: 246000,
  budgetTokens: 300000,
  subsystems: { main: 'always', qq: 'always', bili: 'ondemand', work: 'off', paint: 'off' },
  tasks: [{ id: 't1', state: 'open', createdAt: now - 5 * 60000 }, { id: 't2', state: 'waiting', createdAt: now - 2 * 60000 }],
  steers: 1,
});
ok(text.length <= 500, '心跳 ≤500 字', String(text.length));
ok(text.includes('回合：waiting') && text.includes('12 分钟'), '心跳带阶段/时长');
ok(text.includes('命令：2') && text.includes('running 1'), '心跳带活跃命令');
ok(text.includes('未读：3') && text.includes('待处理：2'), '心跳带未读/台账');
ok(text.includes('246k/300k'), '心跳带上下文');
ok(text.includes('bili ondemand'), '心跳带子系统三态');
ok(text.includes('心跳：5 分钟'), '心跳带间隔');

const noted = noteHeartbeat({ ...DEFAULT_KERNEL_STATE, lastSignature: 'a' }, { now, signature: 'a', heartbeatMs: 300000 });
ok(noted.heartbeatAt === now + 300000 && noted.spinCount === 1, '签名没变 → spin+1');
const changed = noteHeartbeat(noted, { now: now + 1000, signature: 'b', heartbeatMs: 300000 });
ok(changed.spinCount === 0 && changed.lastProgressAt === now + 1000, '签名变了 → 进度刷新');

const baseKernel = { turnStopping: true, turnStoppingMaxSteers: 3, softTurnLimitMs: 7200000 };
const baseState = { phase: 'waiting', steers: 0, turnStartedAt: now - 1000 };
ok(shouldKeepAlive({ kernel: baseKernel, state: baseState, now, hasWork: true, turnStartedAt: baseState.turnStartedAt }).keep === true, '有活 → 续命');
ok(shouldKeepAlive({ kernel: { ...baseKernel, turnStopping: false }, state: baseState, now, hasWork: true }).keep === false, 'flag 关 → 不续命');
ok(shouldKeepAlive({ kernel: baseKernel, state: { ...baseState, phase: 'sleeping' }, now, hasWork: true }).keep === false, '睡觉 → 不拦');
ok(shouldKeepAlive({ kernel: baseKernel, state: baseState, now, hasWork: false }).keep === false, '没活 → 不续命');
ok(shouldKeepAlive({ kernel: baseKernel, state: { ...baseState, steers: 3 }, now, hasWork: true }).keep === false, 'steer 预算用完 → 不续命');
ok(shouldKeepAlive({ kernel: baseKernel, state: baseState, now, hasWork: true, turnStartedAt: now - 7200000 }).keep === false, '到 2 小时软上限 → 不续命');

if (failures) {
  console.error(`\n❌ test-kernel-heartbeat 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-kernel-heartbeat 通过');
