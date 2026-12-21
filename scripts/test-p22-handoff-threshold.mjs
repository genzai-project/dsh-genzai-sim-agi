// P22-R4 / P34-R5：30 万提醒 / 35 万强制 / 超 5 分钟强制。
import assert from 'node:assert/strict';
import { handoffDecision } from '../src/subsystems/handoff.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const budget = 300000;
const forceAtTokens = 350000;
const now = Date.parse('2026-11-22T12:00:00.000Z');

ok(handoffDecision({ tokens: 299999, budget, forceAtTokens, now }).due === false, '29.9 万不到提醒线');
ok(handoffDecision({ tokens: 300000, budget, forceAtTokens, now }).due === true, '30 万到提醒线');
ok(handoffDecision({ tokens: 315000, budget, forceAtTokens, now }).force === false, '31.5 万不再强制（旧 1.05 倍已取消）');
ok(handoffDecision({ tokens: 349999, budget, forceAtTokens, now }).force === false, '34.99 万不强制');
ok(handoffDecision({ tokens: 350000, budget, forceAtTokens, now }).force === true, '35 万强制');
ok(handoffDecision({ tokens: 300000, budget, forceAtTokens, nudges: 3, dueAt: now, now }).force === false, '提醒 3 次不强制（只记录提醒）');
ok(handoffDecision({ tokens: 300000, budget, forceAtTokens, dueAt: now - 299000, now }).force === false, '差 1 秒不到 5 分钟不强制');
ok(handoffDecision({ tokens: 300000, budget, forceAtTokens, dueAt: now - 301000, now }).force === true, '超 5 分钟强制');
ok(handoffDecision({ tokens: 300000, budget, forceAtTokens, dueAt: '2026-11-22T11:54:00.000Z', now }).force === true, 'dueAt 字符串也认');
ok(handoffDecision({ tokens: 300000, budget, now }).force === false, '没给强制线时按旧 1.05 倍（31.5 万）也不强制 30 万');
ok(handoffDecision({ tokens: 0, budget, forceAtTokens }).force === false, 'token 为 0 不触发');
ok(handoffDecision({ tokens: 300000, budget: 0, forceAtTokens }).force === false, 'budget 为 0 不触发');

if (failures) {
  console.error(`\n❌ test-p22-handoff-threshold 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p22-handoff-threshold 通过');
