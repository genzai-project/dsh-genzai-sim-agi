#!/usr/bin/env node
/**
 * P31-R3：QQ 回执归一化。
 * QQ 历史上把 sent/failed/messageId 写在 result 内/外，且 ok 可能写反；
 * 这里钉住：能落到 result、sent>0 && failed=0 且无 error 时算成功、旧记录不崩。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCommand, dispatchCommand, updateCommand, readCommands } from '../src/subsystems/commands.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-command-result-'));
fs.mkdirSync(path.join(dir, 'subsystems'), { recursive: true });

function newRunning() {
  const created = createCommand(dir, {
    target: 'qq', kind: 'task', goal: '测试 QQ 回执', payload: { key: 'private:1' },
  }, { by: 'main' });
  assert.equal(created.ok, true, `建单失败：${JSON.stringify(created)}`);
  const id = created.command.id;
  const dispatched = dispatchCommand(dir, id, { by: 'main' });
  assert.equal(dispatched.ok, true, `派单失败：${JSON.stringify(dispatched)}`);
  const running = updateCommand(dir, id, { state: 'running' }, { by: 'system' });
  assert.equal(running.ok, true, `置 running 失败：${JSON.stringify(running)}`);
  return id;
}

// 1) result 内 sent/failed，没有 ok：按成功记，并补摘要
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'done',
    result: { sent: 1, failed: 0, messageId: 'msg-1' },
  }, { by: 'qq' });
  assert.equal(saved.ok, true, `回写失败：${JSON.stringify(saved)}`);
  assert.equal(saved.command.result.ok, true, 'sent=1/failed=0 应算成功');
  assert.equal(saved.command.result.sent, 1);
  assert.equal(saved.command.result.failed, 0);
  assert.equal(saved.command.result.messageId, 'msg-1');
  assert.match(saved.command.result.summary, /已发出 1 条/);
}

// 2) ok 写反成 false，但 sent=1/failed=0/无 error：仍算成功
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'done',
    result: { ok: false, sent: 1, failed: 0 },
  }, { by: 'qq' });
  assert.equal(saved.ok, true);
  assert.equal(saved.command.result.ok, true, '有硬证据（发出 1 条）就不该显示失败');
}

// 2b) 执行型子系统 done 只有 summary/artifacts、没写 ok：按成功记
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'done',
    result: { summary: '出了一张图', artifacts: ['D:/out/a.png'] },
  }, { by: 'qq' });
  assert.equal(saved.command.result.ok, true, 'summary/artifacts 是成功硬证据');
}

// 3) 有 error：保持失败，不能被推断成成功
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'failed',
    result: { ok: false, sent: 1, failed: 0, error: '403' },
  }, { by: 'qq' });
  assert.equal(saved.ok, true);
  assert.equal(saved.command.result.ok, false, '有 error 不能算成功');
  assert.equal(saved.command.result.error, '403');
}

// 4) 顶层别名（不在 result 里）也要落到 result
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'done', sent: 2, failed: 0, summary: '发出两条',
  }, { by: 'qq' });
  assert.equal(saved.ok, true);
  assert.equal(saved.command.result.ok, true);
  assert.equal(saved.command.result.sent, 2);
  assert.equal(saved.command.result.summary, '发出两条');
}

// 5) 部分失败：ok=false，保留 sent/failed，不补成功摘要
{
  const id = newRunning();
  const saved = updateCommand(dir, id, {
    state: 'failed',
    result: { sent: 1, failed: 1 },
  }, { by: 'qq' });
  assert.equal(saved.ok, true);
  assert.equal(saved.command.result.ok, false);
  assert.equal(saved.command.result.sent, 1);
  assert.equal(saved.command.result.failed, 1);
  assert.equal(saved.command.result.summary, '');
}

// 6) 旧记录/空 result 不崩
{
  const created = createCommand(dir, { target: 'qq', kind: 'task', goal: '没有结果' }, { by: 'main' });
  assert.equal(created.ok, true);
  const read = readCommands(dir);
  assert.ok(Array.isArray(read.items));
  assert.ok(read.items.some((item) => item.id === created.command.id));
}

// 7) P47-fix1：running 先写 result 再 done；done 空结果可由主循环补一次
{
  const id = newRunning();
  const saved = updateCommand(dir, id, { result: { ok: true, summary: '先写结果' } }, { by: 'qq' });
  assert.equal(saved.ok, true, `running 只写 result 失败：${JSON.stringify(saved)}`);
  assert.equal(saved.command.state, 'running');
  assert.equal(saved.command.result.summary, '先写结果');
  const done = updateCommand(dir, id, { state: 'done' }, { by: 'qq' });
  assert.equal(done.ok, true, `再写 done 失败：${JSON.stringify(done)}`);
  assert.equal(done.command.state, 'done');
  assert.equal(done.command.result.summary, '先写结果', 'done 不能把已有 result 冲掉');
}
{
  const created = createCommand(dir, { target: 'bili', kind: 'task', goal: 'done 空结果' }, { by: 'main' });
  const id = created.command.id;
  dispatchCommand(dir, id, { by: 'main' });
  updateCommand(dir, id, { state: 'running' }, { by: 'system' });
  const done = updateCommand(dir, id, { state: 'done' }, { by: 'bili' });
  assert.equal(done.ok, true, `bili done 失败：${JSON.stringify(done)}`);
  assert.equal(done.command.result, null);
  const repaired = updateCommand(dir, id, { result: { ok: true, summary: '主循环补回写' } }, { by: 'main' });
  assert.equal(repaired.ok, true, `主循环补空结果失败：${JSON.stringify(repaired)}`);
  assert.equal(repaired.command.state, 'done');
  assert.equal(repaired.command.result.summary, '主循环补回写');
  const frozen = updateCommand(dir, id, { result: { ok: true, summary: '再改' } }, { by: 'main' });
  assert.equal(frozen.ok, false);
  assert.equal(frozen.code, 'COMMAND_TERMINAL', '已有结果不能再覆盖');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('✓ test-command-result');
