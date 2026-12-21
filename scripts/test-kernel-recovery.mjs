// @domain main
// P45-R2：恢复判定（会话在→短续接一次；不在→完整首启；再失败→报主人）。
import { recoveryDecision, softTurnLimitDecision } from '../src/subsystems/kernel.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(recoveryDecision({ sessionExists: false }).action === 'bootstrap', '会话不在 → 完整首启');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'error', recoveryCount: 0 }).action === 'resume', '异常结束 → 短续接');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'error', recoveryCount: 1 }).action === 'report', '再失败 → 报主人');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'sleep' }).action === 'none', '正常睡 → 不恢复');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'handoff' }).action === 'none', '交接 → 不恢复');
ok(recoveryDecision({ sessionExists: true, lastTurnEnd: 'stop' }).action === 'none', '主人关 → 不恢复');
ok(recoveryDecision({ sessionExists: true, recoveryCount: 5, maxRetries: 5 }).action === 'report', '自定义重试上限');

const now = 1_800_000_000_000;
const soft = softTurnLimitDecision({ turnStartedAt: now - 3 * 3600_000, now });
ok(soft.nudge === true && soft.minutes === 180, '3 小时 → 软提醒');
ok(softTurnLimitDecision({ turnStartedAt: now - 3 * 3600_000, now, lastNudgeAt: now - 60_000 }).nudge === false, '软提醒冷却');
ok(softTurnLimitDecision({ turnStartedAt: now - 3600_000, now }).nudge === false, '1 小时不提醒');

if (failures) {
  console.error(`\n❌ test-kernel-recovery 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-kernel-recovery 通过');
