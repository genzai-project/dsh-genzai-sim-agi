// P14-R3：命令状态机收口——取消权限 / 回写契约 / 同代号防重开。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCommand, updateCommand } from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r3-cmd-'));
let seq = 0;
function dirWith(state = 'running', extra = {}) {
  const dir = path.join(root, `c${++seq}`);
  fs.mkdirSync(path.join(dir, 'subsystems'), { recursive: true });
  const now = new Date().toISOString();
  const item = {
    id: `cmd-${seq}`, characterId: 'char-x', target: 'work', kind: 'task',
    goal: '把 A 写进 _work', state, taskCode: 'T1', level: 3, risk: 'R1',
    createdAt: now, updatedAt: now,
    result: { ok: false, summary: '', artifacts: [], memoryRefs: [], error: '' },
    plan: '第一步 A；第二步 B',
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'subsystems', 'commands.json'),
    JSON.stringify({ version: 1, seq, items: [item], updatedAt: now }));
  return { dir, id: item.id };
}

try {
  // 已批准/执行中：主循环不能取消，主人可以
  {
    const { dir, id } = dirWith('running');
    const denied = updateCommand(dir, id, { state: 'cancelled' }, { by: 'main' });
    ok(denied.ok === false && denied.code === 'COMMAND_OWNER_ONLY', '主循环不能取消 running 的单');
    ok(String(denied.hint || '').includes('主人'), '拒绝时给主人处理的提示');
    const owner = updateCommand(dir, id, { state: 'cancelled' }, { by: 'owner' });
    ok(owner.ok === true && owner.command.state === 'cancelled', '主人可以取消 running 的单');
  }
  {
    const { dir, id } = dirWith('main_approved');
    const denied = updateCommand(dir, id, { state: 'cancelled' }, { by: 'main' });
    ok(denied.ok === false && denied.code === 'COMMAND_OWNER_ONLY', '主循环不能取消 main_approved 的单');
  }
  {
    const { dir, id } = dirWith('planned');
    const allowed = updateCommand(dir, id, { state: 'cancelled' }, { by: 'main' });
    ok(allowed.ok === true, '还没批准（planned）主循环可以撤');
  }

  // done 必须写 result.summary
  {
    const { dir, id } = dirWith('running');
    const missing = updateCommand(dir, id, { state: 'done' }, { by: 'work' });
    ok(missing.ok === false && missing.code === 'COMMAND_RESULT_REQUIRED', 'done 没 summary 被拒');
    ok(String(missing.hint || '').includes('result'), '拒绝时给 result 写法');
    const good = updateCommand(dir, id, {
      state: 'done',
      result: { ok: true, summary: '写好了，在 _work/tasks/T1', artifacts: ['_work/tasks/T1/a.txt'] },
    }, { by: 'work' });
    ok(good.ok === true && good.command.state === 'done', 'done 带 summary 通过');
    ok(good.command.result.summary.includes('_work'), 'summary 落盘');
  }

  // failed 必须写 result.error
  {
    const { dir, id } = dirWith('running');
    const missing = updateCommand(dir, id, { state: 'failed' }, { by: 'work' });
    ok(missing.ok === false && missing.code === 'COMMAND_RESULT_REQUIRED', 'failed 没 error 被拒');
    const good = updateCommand(dir, id, {
      state: 'failed',
      result: { ok: false, error: 'ACL 拒绝写 _work/tasks' },
    }, { by: 'work' });
    ok(good.ok === true && good.command.state === 'failed', 'failed 带 error 通过');
  }

  // 同 taskCode 15 分钟内主循环不能重复建单；主人可以
  {
    const dir = path.join(root, 'dup');
    fs.mkdirSync(dir, { recursive: true });
    const first = createCommand(dir, { target: 'work', goal: '第一张', taskCode: 'T-dup' }, { by: 'main', characterId: 'char-x' });
    ok(first.ok === true, '第一张建成功');
    const second = createCommand(dir, { target: 'work', goal: '第二张', taskCode: 'T-dup' }, { by: 'main', characterId: 'char-x' });
    ok(second.ok === false && second.code === 'COMMAND_DUPLICATE', '同代号 15 分钟内重开被拒');
    ok(String(second.hint || '').includes('主人'), '拒绝时让人找主人');
    const owner = createCommand(dir, { target: 'work', goal: '主人重开', taskCode: 'T-dup' }, { by: 'owner', characterId: 'char-x' });
    ok(owner.ok === true, '主人可以重开同代号');
    const other = createCommand(dir, { target: 'work', goal: '别的活', taskCode: 'T-other' }, { by: 'main', characterId: 'char-x' });
    ok(other.ok === true, '不同代号不受影响');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-work-writeback 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-work-writeback 通过');
