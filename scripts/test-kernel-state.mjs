// @domain main
// P45-R2：内核状态/任务台账/state.json kernel 字段（纯逻辑 + 临时目录，不碰 data/）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_KERNEL_STATE, normalizeKernelState, upsertKernelTask, closeKernelTask,
  openKernelTasks, hasOpenWork, PHASES,
} from '../src/subsystems/kernel.js';
import { readSubsystemState, patchKernelState, readKernelState } from '../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(PHASES.includes('waiting') && PHASES.includes('sleeping') && PHASES.includes('handing-off'), '状态机阶段齐全');
const empty = normalizeKernelState(null);
ok(empty.phase === DEFAULT_KERNEL_STATE.phase && empty.tasks.length === 0, '缺省状态安全');
ok(normalizeKernelState({ phase: 'nope' }).phase === DEFAULT_KERNEL_STATE.phase, '非法阶段回默认');
ok(normalizeKernelState({ tasks: [{ id: '' }, { id: 't1', summary: '做一件事' }] }).tasks.length === 1, '空 id 任务被过滤');

const now = 1_800_000_000_000;
let state = upsertKernelTask({}, { id: 't1', kind: 'owner', summary: '写 R2', state: 'open' }, now);
ok(state.tasks.length === 1 && state.lastProgressAt === now, '新增任务并推进 progress');
state = upsertKernelTask(state, { id: 't1', summary: '写 R2（改）', state: 'waiting', dueAt: now + 60_000 }, now + 1000);
ok(state.tasks.length === 1 && state.tasks[0].summary === '写 R2（改）' && state.tasks[0].state === 'waiting', '同 id 覆盖，不重复');
ok(openKernelTasks(state).length === 1 && hasOpenWork(state.tasks) === true, 'waiting 也算活');
const closed = closeKernelTask(state, 't1', 'done', '完成', now + 2000);
ok(closed.tasks[0].state === 'done' && hasOpenWork(closed.tasks) === false, '收口后没有活');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-state-'));
try {
  const before = readSubsystemState(dir, 'char-test');
  ok(before.kernel && before.kernel.phase === 'idle', 'state.json 缺 kernel 时补默认');
  const patched = patchKernelState(dir, 'char-test', (kernel) => ({ ...kernel, phase: 'waiting', tasks: [{ id: 't2', summary: '等', state: 'waiting' }] }));
  ok(patched.phase === 'waiting' && patched.tasks.length === 1, 'patchKernelState 写回');
  const reread = readKernelState(dir, 'char-test');
  ok(reread.phase === 'waiting' && reread.tasks[0].id === 't2', 'readKernelState 读到写回值');
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'subsystems', 'state.json'), 'utf8'));
  ok(raw.kernel.phase === 'waiting', '落盘在 state.json 的 kernel 段');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-kernel-state 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-kernel-state 通过');
