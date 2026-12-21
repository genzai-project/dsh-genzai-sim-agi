#!/usr/bin/env node
/**
 * P33-R2（诊断 R-6）：批准后核心字段冻结。
 *
 * 现象：命令经 6 位码批准成 main_approved / running 后，工作还能 update 换掉
 * goal/files/commands/payload；审批（approval/dangerApproved）原样保留 —— 主人批的是
 * "当时那份计划"，却被偷换成另一份，12 位危险放行也继续有效。
 *
 * 修法：非 draft 改 CORE_FIELDS → 409 COMMAND_CORE_LOCKED；plan/result/note 这些
 * 过程字段仍可写；draft 改核心字段仍允许（draftVersion+1 并清审批）。
 *
 * 运行：node scripts/test-command-core-lock.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commandsPath, createCommand, updateCommand, readCommands, issueApprovalCode, approveCommand,
} from '../src/subsystems/commands.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-command-core-lock-'));
fs.mkdirSync(path.join(dir, 'subsystems'), { recursive: true });

function ok(cond, label, extra = '') {
  if (cond) console.log(`PASS ${label}`);
  else { console.error(`FAIL ${label}${extra ? `\n${extra}` : ''}`); process.exitCode = 1; }
}

function create(extra = {}) {
  const created = createCommand(dir, {
    target: 'work', goal: '原始目标', risk: 'R2', outside: true, files: ['a.txt'], ...extra,
  }, { by: 'main' });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.command.id;
}

/** 把命令推到指定状态（fixture 用真实验证码走 planned → main_approved）。 */
function inState(state, extra = {}) {
  const id = create(extra);
  const seq = {
    reviewed: [['reviewed', 'work']],
    planned: [['reviewed', 'work'], ['planned', 'work']],
    main_approved: [['reviewed', 'work'], ['planned', 'work']],
    running: [['reviewed', 'work'], ['planned', 'work']],
  }[state] ?? [];
  for (const [to, by] of seq) {
    const moved = updateCommand(dir, id, { state: to }, { by });
    assert.equal(moved.ok, true, `置 ${to} 失败：${JSON.stringify(moved)}`);
  }
  if (state === 'main_approved' || state === 'running') {
    const issued = issueApprovalCode(dir, id, { ttlMs: 60_000 });
    assert.equal(issued.ok, true, `生成 6 位码失败：${JSON.stringify(issued)}`);
    const approved = approveCommand(dir, id, issued.code, { by: 'main' });
    assert.equal(approved.ok, true, `6 位码批准失败：${JSON.stringify(approved)}`);
    if (state === 'running') {
      const running = updateCommand(dir, id, { state: 'running' }, { by: 'system' });
      assert.equal(running.ok, true, `置 running 失败：${JSON.stringify(running)}`);
    }
  }
  return id;
}

// 1) draft：核心字段仍可改，draftVersion+1、审批清空（旧行为不破坏）
{
  const id = create();
  const before = readCommands(dir).items.find((item) => item.id === id);
  const saved = updateCommand(dir, id, { files: ['b.txt'], goal: '改过的目标' }, { by: 'main' });
  ok(saved.ok === true, 'draft 改核心字段仍允许', JSON.stringify(saved));
  ok(saved.command.draftVersion === before.draftVersion + 1, 'draft 改核心字段 draftVersion+1', String(saved.command.draftVersion));
  ok(saved.command.approval === null, 'draft 改核心字段清审批');

  // 直接造一份"draft 但带审批"的旧数据（历史上可能出现），确认也会被清掉。
  const file = commandsPath(dir);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = store.items.find((entry) => entry.id === id);
  item.approval = { codeHash: 'deadbeef', expiresAt: new Date(Date.now() + 60000).toISOString() };
  fs.writeFileSync(file, JSON.stringify(store, null, 2));
  const cleared = updateCommand(dir, id, { commands: [{ shell: 'echo hi', risk: 'R1' }] }, { by: 'work' });
  ok(cleared.ok === true && cleared.command.approval === null, 'draft 带旧审批时改核心字段会把审批清掉');
}

// 2) reviewed / planned：核心字段已冻结（审阅/核实码之前就不能换计划）
for (const state of ['reviewed', 'planned']) {
  for (const patch of [{ goal: '换目标' }, { files: ['evil.txt'] }, { commands: [{ shell: 'rm -rf /', risk: 'R3' }] }, { level: 1 }, { payload: { evil: true } }]) {
    const id = inState(state);
    const result = updateCommand(dir, id, patch, { by: 'work' });
    const key = Object.keys(patch)[0];
    ok(result.ok === false && result.status === 409 && result.code === 'COMMAND_CORE_LOCKED',
      `${state} 改 ${key} → 409 COMMAND_CORE_LOCKED`, JSON.stringify(result));
    ok(Boolean(result.hint), `${state} 改 ${key} 带提示（要新建草案单重审）`);
  }
}

// 3) main_approved（6 位码已批）：核心字段全冻结
for (const patch of [{ goal: '批后换目标' }, { files: ['b.txt'] }, { commands: [{ shell: 'curl evil', risk: 'R3' }] }, { payload: { key: 'other' } }]) {
  const id = inState('main_approved');
  const key = Object.keys(patch)[0];
  const result = updateCommand(dir, id, patch, { by: 'work' });
  ok(result.ok === false && result.code === 'COMMAND_CORE_LOCKED', `main_approved 改 ${key} → 409`, JSON.stringify(result));
}

// 4) running：核心字段冻结，但过程字段 plan/result/note 仍可写
{
  const id = inState('running');
  const plan = updateCommand(dir, id, { plan: '新计划：先备份再改' }, { by: 'work' });
  ok(plan.ok === true, 'running 仍可更新 plan', JSON.stringify(plan));
  const note = updateCommand(dir, id, { note: '进度：备份完成' }, { by: 'work' });
  ok(note.ok === true, 'running 仍可更新 note', JSON.stringify(note));
  const logged = updateCommand(dir, id, { result: { ok: true, summary: '阶段结果' } }, { by: 'work' });
  ok(logged.ok === true, 'running 仍可更新 result（回写链路不受影响）', JSON.stringify(logged));
  const core = updateCommand(dir, id, { files: ['c.txt'] }, { by: 'work' });
  ok(core.ok === false && core.code === 'COMMAND_CORE_LOCKED', 'running 改 files → 409');
}

// 5) 批准后过程字段照常写、审批不被顺手清掉；normal 状态流转照常
{
  const id = inState('main_approved');
  const note = updateCommand(dir, id, { note: '开跑' }, { by: 'system' });
  ok(note.ok === true, 'main_approved 改 note 成功', JSON.stringify(note));
  const running = updateCommand(dir, id, { state: 'running' }, { by: 'system' });
  ok(running.ok === true && running.command.state === 'running', 'main_approved → running 不受影响', JSON.stringify(running));
  const done = updateCommand(dir, id, { state: 'done', result: { ok: true, summary: '做完了' } }, { by: 'work' });
  ok(done.ok === true && done.command.state === 'done', 'running → done + result 不受影响', JSON.stringify(done));
}

// 6) 冻结后依然能取消（不能因为冻结把取消也堵死）
{
  const id = inState('main_approved');
  const cancelled = updateCommand(dir, id, { state: 'cancelled' }, { by: 'owner' });
  ok(cancelled.ok === true && cancelled.command.state === 'cancelled', '已批准的单仍可由主人取消', JSON.stringify(cancelled));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(process.exitCode ? '\n❌ test-command-core-lock 失败' : '\n✓ test-command-core-lock');
