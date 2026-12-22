// P45-R3：常驻入口 5 个缺口（心跳文案/阶段映射/恢复/ISO 台账/turn-stopping 注册时机）。
import {
  timeMs, tasksFromCommands, decideLedgerAction, buildHeartbeatText, noteHeartbeat,
  turnEndPhase, recoveryDecision, shouldKeepAlive, normalizeKernelState,
  planAutoResume, resetRecovery,
} from '../src/subsystems/kernel.js';
import { normalizeKernelConfig, DEFAULT_KERNEL_CONFIG, spineEnabledFor } from '../src/subsystems/config.js';
import { registerTurnStopping } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/turn-stopping.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 1) 时间戳兼容 ISO
const iso = '2026-12-01T10:00:00.000Z';
ok(timeMs(iso) === Date.parse(iso), 'timeMs 解析 ISO');
ok(timeMs(1796119200000) === 1796119200000, 'timeMs 保留毫秒');
ok(timeMs('bad') === 0, 'timeMs 非法回 0');
const now = Date.parse('2026-12-01T11:00:00.000Z');
const fromCmd = tasksFromCommands([
  { id: 'c1', target: 'bili', state: 'running', goal: '看视频', createdAt: iso, updatedAt: iso },
  { id: 'c2', target: 'paint', state: 'running', goal: '出图', createdAt: '2026-12-01T09:00:00.000Z', updatedAt: iso },
], now);
ok(fromCmd[0].createdAt === Date.parse(iso) && fromCmd[1].createdAt < fromCmd[0].createdAt, '命令 ISO 时间进入台账');
const oldest = decideLedgerAction({ tasks: fromCmd, now, waitingMs: 45000 });
ok(oldest.action === 'short-sleep', 'ISO 台账 waiting → 短 sleep');

// 2) 心跳文案写入 state 并包含未读/最近结果
const hb = buildHeartbeatText({
  now, phase: 'waiting', heartbeatMs: 300000,
  commands: [{ id: 'c1', state: 'running' }], unread: 2, lastResult: 'c1 running',
  contextTokens: 246000, budgetTokens: 300000,
  subsystems: { main: 'always', qq: 'off' },
  tasks: fromCmd,
});
ok(hb.includes('未读：2') && hb.includes('最近 c1 running') && hb.includes('246k/300k'), '心跳字段齐');
const noted = noteHeartbeat(normalizeKernelState({ lastSignature: 'same' }), {
  now, signature: 'same', heartbeatMs: 300000, heartbeatText: hb,
});
ok(noted.heartbeatText === hb && noted.heartbeatAt === now + 300000, 'noteHeartbeat 保存 heartbeatText');

// 3) turn/end 阶段映射
ok(turnEndPhase({ kind: 'completed', hasWork: false }) === 'sleeping', '正常完成没活 → sleeping');
ok(turnEndPhase({ kind: 'completed', hasWork: true }) === 'waiting', '正常完成有活 → waiting');
ok(turnEndPhase({ kind: 'completed', hasWork: true, handingOff: true }) === 'handing-off', '交接中 → handing-off');
ok(turnEndPhase({ kind: 'error', hasWork: true }) === 'interrupted', 'error → interrupted');
ok(turnEndPhase({ kind: 'aborted', hasWork: false }) === 'sleeping', '被主人停且没活 → sleeping');

// 4) 恢复判定 / 续命
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'error', recoveryCount: 0 }).action === 'resume', '异常恢复一次');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'error', recoveryCount: 1 }).action === 'report', '再失败报主人');
ok(turnEndPhase({ kind: 'unknown', hasWork: false }) === 'sleeping', '未知 reason 没活 → sleeping（死分支已修）');
let auto = normalizeKernelState();
const firstResume = planAutoResume(auto, { now, maxRetries: 1 });
ok(firstResume.action === 'resume' && firstResume.state.recoveryCount === 1, '第一次自动 resume 放行');
const secondResume = planAutoResume(firstResume.state, { now: now + 15000, maxRetries: 1 });
ok(secondResume.action === 'exhausted' && secondResume.state.phase === 'sleeping', '第二次自动 resume → exhausted/sleeping');
ok(secondResume.state.lastError === 'recovery exhausted', 'exhausted 写 lastError');
ok(resetRecovery(secondResume.state, now + 20000).recoveryCount === 0, '手动/事件唤醒可重置恢复预算');
ok(shouldKeepAlive({
  kernel: { turnStopping: true, turnStoppingMaxSteers: 3, softTurnLimitMs: 7200000 },
  state: { phase: 'waiting', steers: 0, turnStartedAt: now - 1000 },
  now, hasWork: true, turnStartedAt: now - 1000,
}).keep === true, '有活续命');

// 5) turn-stopping 注册时机：始终注册，handler 再判 flag
let createdHook = null;
let scoped = null;
registerTurnStopping({
  ctx: { on(name, callback) { if (name === 'agent/created') createdHook = callback; return () => {}; } },
  getKernel: () => ({ turnStopping: false }),
  getState: () => ({ phase: 'waiting' }),
  hasWork: () => true,
  steer: async () => { throw new Error('should not steer'); },
  isTarget: () => true,
  log: () => {},
});
createdHook?.({ agent: { id: 'genzai-main-x', ctx: { on(name, callback) { if (name === 'agent/turn-stopping') scoped = callback; return () => {}; } } } });
ok(typeof scoped === 'function', 'flag 关也注册 scoped listener');
let threw = false;
try { await scoped?.({ agent: { id: 'genzai-main-x' }, turn: 1, signal: { aborted: false } }); } catch { threw = true; }
ok(threw === false, 'flag 关 handler 不 steer/不抛');

// 6) 默认 flag（R4：主循环常驻 + main/qq 脊梁 + QQ steer；turnStopping 仍关）
const k = normalizeKernelConfig(null);
ok(k.residentMain === true && k.spinePrompt === true && k.spinePlatforms.join(',') === 'main,qq,wechat,bili,paint,work,game', 'R7 默认 main 常驻 + 七面脊梁（P80-S6 加游戏）');
ok(k.turnStopping === false && k.steerQq === true && k.ondemand === true, 'R7 steerQq 开 / ondemand 开 / turnStopping 仍关');
ok(spineEnabledFor({ kernel: { spinePrompt: true, spinePlatforms: ['main'] } }, 'main') === true, 'main 脊梁开');
ok(spineEnabledFor({ kernel: { spinePrompt: true, spinePlatforms: ['main'] } }, 'qq') === false, '显式只开 main 时 QQ 不走脊梁');
ok(DEFAULT_KERNEL_CONFIG.heartbeatMs === 300000, '心跳 5 分钟');

if (failures) {
  console.error(`\n❌ test-main-resident 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-resident 通过');
