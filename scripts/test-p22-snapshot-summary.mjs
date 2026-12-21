// P22-R2：命令摘要行契约。
//
// 列表/状态/等待事件只回摘要，完整 question/plan/result/transitions 用 status 单条取。
// 这条测试锁住“摘要不能偷偷变大/不能把大字段带回来”，否则 30 条命令又会回到 49k。
import assert from 'node:assert/strict';
import { commandSummary } from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const big = {
  id: 'cmd-20261122-9999',
  characterId: 'c1',
  target: 'work',
  kind: 'task',
  goal: '改'.repeat(500),
  taskCode: 'T-1',
  state: 'running',
  level: 3,
  risk: 'R2',
  updatedAt: '2026-11-22T12:00:00.000Z',
  outside: true,
  createdBy: 'main',
  question: '问'.repeat(1000),
  answer: '答'.repeat(1000),
  plan: '计'.repeat(3000),
  verify: ['验'.repeat(500)],
  rollback: '滚'.repeat(500),
  files: ['a', 'b'],
  commands: ['c1'],
  transitions: Array.from({ length: 20 }, (_, i) => ({ from: 'draft', to: `s${i}`, at: 'x', by: 'main', note: 'n' })),
  payload: { key: 'private:1', text: 'secret' },
  result: { ok: true, summary: '结'.repeat(500), error: '', artifacts: ['x'] },
};

const summary = commandSummary(big);
const text = JSON.stringify(summary);
ok(summary.id === big.id && summary.state === 'running', '摘要保留 id/state');
ok(summary.goal.length === 120, 'goal 截 120 字', String(summary.goal.length));
ok(summary.questionPreview.length === 80, 'questionPreview 截 80 字', String(summary.questionPreview.length));
ok(summary.hasQuestion === true, 'hasQuestion 标记');
ok(summary.resultOk === true && summary.resultSummary.length === 80, 'result 摘要 ≤80');
ok(summary.fileCount === 2 && summary.commandCount === 1, '文件/命令数保留');
for (const key of ['question', 'answer', 'plan', 'verify', 'rollback', 'transitions', 'payload', 'result']) {
  ok(!(key in summary), `摘要不含大字段 ${key}`);
}
ok(text.length < 900, `摘要总长 <900（实际 ${text.length}）`);
ok(JSON.stringify(big).length > 5000, 'fixture 本身足够大');

const empty = commandSummary(null);
ok(empty.id === '' && empty.state === '' && empty.hasQuestion === false, '空命令安全降级');
ok(empty.level === 0 && empty.fileCount === 0 && empty.commandCount === 0, '空命令数值归零');

if (failures) {
  console.error(`\n❌ test-p22-snapshot-summary 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p22-snapshot-summary 通过');
