#!/usr/bin/env node
/**
 * P52-R15-F4：僵尸命令清理（reapStaleCommands）。
 *
 * 钉住：
 *   · 只取消 running + lastHeartbeatAt 空 + updatedAt 超过 24h 的命令；
 *   · dry-run 不改文件，只统计；
 *   · apply 只取消老单，goal/result 保留，transition 记 stale cleanup（by:'system'），幂等；
 *   · 有 heartbeat / 不到 24h / done 的命令不动；
 *   · 普通 cancelCommand / updateCommand 的取消权限仍只认 owner（不因维护清理放宽）。
 * 不读真实 data/，全部在临时目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMAND_TRANSITIONS, cancelCommand, commandsPath, createCommand, dispatchCommand,
  readCommands, updateCommand, reapStaleCommands,
} from '../src/subsystems/commands.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-command-reaper-'));
const HOUR = 3600_000;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

function newRunning(goal, { result = null } = {}) {
  const created = createCommand(dir, { target: 'qq', kind: 'task', goal }, { by: 'main' });
  assert.equal(created.ok, true, `建单失败：${JSON.stringify(created)}`);
  const id = created.command.id;
  assert.equal(dispatchCommand(dir, id, { by: 'main' }).ok, true, '派单失败');
  assert.equal(updateCommand(dir, id, { state: 'running' }, { by: 'system' }).ok, true, '置 running 失败');
  if (result) assert.equal(updateCommand(dir, id, { result }, { by: 'qq' }).ok, true, '写 result 失败');
  return id;
}

function patchItem(id, patch) {
  const file = commandsPath(dir);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = store.items.find((entry) => entry.id === id);
  assert.ok(item, `找不到命令 ${id}`);
  Object.assign(item, patch);
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

try {
  const old1 = newRunning('旧 QQ 单 1');
  const old2 = newRunning('旧 QQ 单 2', { result: { ok: true, summary: '旧单结果要保留' } });
  const recent = newRunning('刚派的单，不到 24h');
  const done = newRunning('已经做完的单');

  // done：跑完的单不参与扫描。
  const doneResult = updateCommand(dir, done, {
    state: 'done', result: { ok: true, summary: '做完了' },
  }, { by: 'qq' });
  assert.equal(doneResult.ok, true, '置 done 失败');

  patchItem(old1, { updatedAt: iso(now - 48 * HOUR) });
  patchItem(old2, { updatedAt: iso(now - 30 * HOUR) });
  patchItem(recent, { updatedAt: iso(now - 2 * HOUR) });
  patchItem(done, { updatedAt: iso(now - 72 * HOUR) });

  const before = fs.readFileSync(commandsPath(dir), 'utf8');

  // 1) dry-run：只统计，不动文件。
  const dry = reapStaleCommands(dir, { olderThanHours: 24, now, dryRun: true });
  assert.equal(dry.ok, true, `dry-run 失败：${JSON.stringify(dry)}`);
  assert.equal(dry.scanned, 3, `dry-run 只扫 running（实际 ${dry.scanned}）`);
  assert.equal(dry.cancelled, 2, `dry-run 应识别 2 条旧单（实际 ${dry.cancelled}）`);
  assert.equal(dry.skipped, 1, `dry-run 跳过 1 条新单（实际 ${dry.skipped}）`);
  assert.deepEqual([...dry.ids].sort(), [old1, old2].sort(), 'dry-run ids 是两条旧单');
  assert.equal(fs.readFileSync(commandsPath(dir), 'utf8'), before, 'dry-run 不写文件');

  // 2) apply：只取消两条旧单。
  const res = reapStaleCommands(dir, { olderThanHours: 24, now, dryRun: false });
  assert.equal(res.ok, true, `apply 失败：${JSON.stringify(res)}`);
  assert.equal(res.cancelled, 2, `apply 只取消 2 条（实际 ${res.cancelled}）`);
  assert.deepEqual([...res.ids].sort(), [old1, old2].sort(), 'apply ids 是两条旧单');

  const after = readCommands(dir).items;
  const cancelled = after.find((item) => item.id === old1);
  const cancelled2 = after.find((item) => item.id === old2);
  const recentAfter = after.find((item) => item.id === recent);
  const doneAfter = after.find((item) => item.id === done);
  assert.equal(cancelled.state, 'cancelled', 'old1 已取消');
  assert.equal(cancelled2.state, 'cancelled', 'old2 已取消');
  assert.equal(recentAfter.state, 'running', '不到 24h 的单不动');
  assert.equal(doneAfter.state, 'done', 'done 的单不动');
  assert.equal(cancelled.goal, '旧 QQ 单 1', 'goal 保留');
  assert.equal(cancelled2.result?.summary, '旧单结果要保留', 'result 保留');
  assert.equal(cancelled2.goal, '旧 QQ 单 2', 'goal 保留（带 result 的单）');
  const lastTransition = cancelled.transitions[cancelled.transitions.length - 1];
  assert.equal(lastTransition.from, 'running', 'transition from=running');
  assert.equal(lastTransition.to, 'cancelled', 'transition to=cancelled');
  assert.equal(lastTransition.by, 'system', '维护清理 by=system');
  assert.match(lastTransition.note, /stale cleanup \(>24h, no heartbeat\)/, 'transition note 写明 stale cleanup');

  // 3) 幂等：再跑一次不重复取消，也不改文件。
  const rawAfterApply = fs.readFileSync(commandsPath(dir), 'utf8');
  const again = reapStaleCommands(dir, { olderThanHours: 24, now, dryRun: false });
  assert.equal(again.ok, true);
  assert.equal(again.cancelled, 0, `幂等：第二次应取消 0（实际 ${again.cancelled}）`);
  assert.equal(again.scanned, 1, `幂等：只剩 1 条 running（实际 ${again.scanned}）`);
  assert.equal(fs.readFileSync(commandsPath(dir), 'utf8'), rawAfterApply, '幂等：文件不变');

  // 4) 有心跳的 running（哪怕很老）不取消。
  const heartbeatOld = newRunning('老但有心跳的单');
  patchItem(heartbeatOld, {
    updatedAt: iso(now - 48 * HOUR),
    lastHeartbeatAt: iso(now - 10 * 60_000),
  });
  const guarded = reapStaleCommands(dir, { olderThanHours: 24, now, dryRun: true });
  assert.equal(guarded.cancelled, 0, '有 lastHeartbeatAt 的老单不动');
  assert.equal(guarded.scanned, 2, '扫描包含 recent + heartbeatOld');
  assert.equal(guarded.skipped, 2, '两条都跳过');

  // 5) 普通取消权限没有放宽：system/main 仍不能取消 running，只有 owner 能。
  assert.deepEqual(COMMAND_TRANSITIONS.running.cancelled, ['owner'], 'running→cancelled 仍只给 owner');
  const systemCancel = updateCommand(dir, recent, { state: 'cancelled' }, { by: 'system' });
  assert.equal(systemCancel.ok, false, 'system 普通取消仍被拒');
  assert.equal(systemCancel.code, 'COMMAND_OWNER_ONLY', `system 普通取消 code（${systemCancel.code}）`);
  const mainCancel = cancelCommand(dir, recent, { by: 'main' });
  assert.equal(mainCancel.ok, false, 'main 普通取消仍被拒');
  assert.equal(mainCancel.code, 'COMMAND_OWNER_ONLY', `main 普通取消 code（${mainCancel.code}）`);
  const ownerCancel = cancelCommand(dir, recent);
  assert.equal(ownerCancel.ok, true, 'owner 普通取消仍可用');
  assert.equal(ownerCancel.command.state, 'cancelled', 'owner 取消后为 cancelled');

  console.log('✓ test-command-reaper');
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
