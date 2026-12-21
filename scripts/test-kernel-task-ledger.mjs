// @domain main
// P45-R2：任务台账（open→act / waiting→短 sleep / 到期→act / 打转→spin）。
import {
  tasksFromCommands, decideLedgerAction, upsertKernelTask, closeKernelTask,
} from '../src/subsystems/kernel.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const now = 1_800_000_000_000;
const fromCommands = tasksFromCommands([
  { id: 'c1', target: 'bili', state: 'running', goal: '看视频' },
  { id: 'c2', target: 'paint', state: 'planned', goal: '出图' },
  { id: 'c3', target: 'qq', state: 'done', goal: '回完' },
], now);
ok(fromCommands.length === 2, '已完成命令不进台账');
ok(fromCommands.find((item) => item.id === 'cmd:c1')?.state === 'waiting', 'running → waiting');
ok(fromCommands.find((item) => item.id === 'cmd:c2')?.state === 'open', 'planned → open');
ok(fromCommands.every((item) => item.kind === 'command'), '命令派生项 kind=command');

const open = decideLedgerAction({ tasks: [{ id: 'a', state: 'open' }], now });
ok(open.action === 'act', '有 open → act');
const waiting = decideLedgerAction({ tasks: [{ id: 'a', state: 'waiting', dueAt: 0 }], now, waitingMs: 45000 });
ok(waiting.action === 'short-sleep' && waiting.retryInMs === 45000, 'waiting 未到期 → 短 sleep');
const due = decideLedgerAction({ tasks: [{ id: 'a', state: 'waiting', dueAt: now - 1 }], now });
ok(due.action === 'act' && due.reason === 'waiting-due', 'waiting 到期 → act');
const none = decideLedgerAction({ tasks: [], now });
ok(none.action === 'wait', '没有活 → wait');
const spin = decideLedgerAction({
  tasks: [{ id: 'a', state: 'open' }], now,
  signature: 'same', lastSignature: 'same', lastProgressAt: now - 31 * 60000, spinWindowMs: 30 * 60000,
});
ok(spin.action === 'spin', '签名 30 分钟没变 → spin');

let state = upsertKernelTask({}, { id: 't1', summary: '做', state: 'open' }, now);
state = upsertKernelTask(state, { id: 't2', summary: '等', state: 'waiting' }, now + 1);
ok(state.tasks.length === 2, '两条任务');
state = closeKernelTask(state, 't1', 'failed', '失败了', now + 2);
ok(state.tasks.find((item) => item.id === 't1')?.state === 'failed', 'failed 收口');
ok(state.tasks.find((item) => item.id === 't2')?.state === 'waiting', '另一条不受影响');

if (failures) {
  console.error(`\n❌ test-kernel-task-ledger 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-kernel-task-ledger 通过');
