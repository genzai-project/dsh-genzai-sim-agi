// P23：relay 纯策略（8 秒/90 秒/deadline/状态文案/ask 识别）。
import {
  RELAY_HOLDING_MS, RELAY_ASK_TIMEOUT_MS, RELAY_UNREACHABLE_TEXT,
  relayAskDeadline, relayAskExpired, relayRemainingMs, relayStateLine, relayPromptVars, isRelayAskCommand,
} from '../src/relay-policy.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(RELAY_HOLDING_MS === 8000, '铺垫 8 秒', String(RELAY_HOLDING_MS));
ok(RELAY_ASK_TIMEOUT_MS === 90000, '接管最多 90 秒', String(RELAY_ASK_TIMEOUT_MS));
ok(RELAY_UNREACHABLE_TEXT === '联系不上主循环了', '不可达文案');
const created = '2026-11-22T14:00:00.000Z';
const t0 = Date.parse(created);
ok(relayAskDeadline(created) === t0 + 90000, 'deadline = createdAt + 90s');
ok(relayAskExpired(created, t0 + 89999) === false, '未到 90 秒不算超时');
ok(relayAskExpired(created, t0 + 90000) === true, '到 90 秒算超时');
ok(relayRemainingMs(created, t0 + 1000) === 89000, '剩余毫秒');
ok(relayRemainingMs(created, t0 + 999999) === 0, '超时后剩余 0');
ok(relayAskDeadline('bad') === 0 && relayRemainingMs('bad') === 0, '非法时间不崩');

const activeLine = relayStateLine(true);
const inactiveLine = relayStateLine(false);
ok(activeLine.includes('主循环正在接管'), 'active 状态行');
ok(inactiveLine.includes('这段主循环让你自己来') && inactiveLine.includes('问主循环'), 'inactive 状态行');
ok(activeLine !== inactiveLine, '两种状态行不同');
const vars = relayPromptVars(true);
ok(vars.relayActive === 'true' && vars.relayHoldingSec === '8' && vars.relayTimeoutSec === '90', 'provider 变量是字符串');
ok(vars.relayStateLine === activeLine, 'provider 状态行一致');

const relayAsk = { kind: 'ask', payload: { takeover: true, platform: 'qq', key: 'private:1' } };
const biliAsk = { kind: 'ask', payload: { takeover: true, platform: 'bili', key: 'bili' } };
const task = { kind: 'task', payload: { takeover: true, platform: 'qq' } };
ok(isRelayAskCommand(relayAsk) === true, '识别 QQ relay ask');
ok(isRelayAskCommand(biliAsk) === false, 'B站 ask 不算');
ok(isRelayAskCommand(task) === false, 'task 不算');
ok(isRelayAskCommand(null) === false, 'null 不算');

if (failures) {
  console.error(`\n❌ test-qq-relay-policy 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-policy 通过');
