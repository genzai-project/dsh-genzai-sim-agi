// R19：命令表 v2 的等级/审阅/危险放行/关键节点/问答。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCommand, updateCommand, reviewCommand, approveCommand,
  issueApprovalCode, issueOutsideCode, approveDanger, requestGate, approveGate,
  answerCommand, readCommands, levelFromRisk,
} from '../src/subsystems/commands.js';
import { addOwnerCode } from '../src/subsystems/owner-codes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-command-v2-'));
const chDir = path.join(tmp, 'character');
fs.mkdirSync(chDir, { recursive: true });

function make(payload, by = 'main') {
  const r = createCommand(chDir, payload, { by, characterId: 'c1' });
  assert.equal(r.ok, true, r.error);
  return r.command;
}
function toRunning(cmd) {
  updateCommand(chDir, cmd.id, { state: 'reviewed' }, { by: 'work' });
  updateCommand(chDir, cmd.id, { state: 'planned' }, { by: 'work' });
  const issued = issueApprovalCode(chDir, cmd.id, { ttlMs: 60_000 });
  assert.equal(issued.ok, true, issued.error);
  const approved = approveCommand(chDir, cmd.id, issued.code, { by: 'main' });
  assert.equal(approved.ok, true, approved.error);
  const running = updateCommand(chDir, cmd.id, { state: 'running' }, { by: 'system' });
  assert.equal(running.ok, true, running.error);
  return running.command;
}

try {
  ok(levelFromRisk('R0') === 3, 'R0 → 3 级');
  ok(levelFromRisk('R1') === 3, 'R1 → 3 级');
  ok(levelFromRisk('R2') === 2, 'R2 → 2 级');
  ok(levelFromRisk('R3') === 1, 'R3 → 1 级');
  ok(levelFromRisk('R1', true) === 2, '工作区外 R1 → 2 级');

  const l3 = make({ target: 'work', goal: '工作区内写小工具', risk: 'R1' });
  ok(l3.level === 3 && l3.outside === false, 'R1 命令是 3 级工作区内', JSON.stringify({ level: l3.level, outside: l3.outside }));
  const l2 = make({ target: 'work', goal: '工作区外安全改文件', risk: 'R2' });
  ok(l2.level === 2 && l2.outside === true, 'R2 命令是 2 级工作区外', JSON.stringify({ level: l2.level, outside: l2.outside }));
  const l1 = make({ target: 'work', goal: '工作区外危险装插件', risk: 'R3' });
  ok(l1.level === 1 && l1.outside === true, 'R3 命令是 1 级危险', JSON.stringify({ level: l1.level, outside: l1.outside }));

  const reviewed = reviewCommand(chDir, l3.id, { ok: true, reasons: ['路径合规'], by: 'work' });
  ok(reviewed.ok === true && reviewed.command.state === 'reviewed', 'draft → reviewed');
  ok(reviewed.command.review?.ok === true && reviewed.command.review.reasons[0] === '路径合规', '审阅结论/reason 落库');
  ok(reviewCommand(chDir, l3.id, { ok: true, by: 'work' }).ok === false, '只有 draft 能审阅');

  // 2 级：主人私聊 12 位码验过 → dangerApproved（P33-R2：系统码不再被接受）
  const system2 = issueOutsideCode(chDir, l2.id, { ttlMs: 60_000 });
  ok(system2.ok === true, '兼容：仍能生成系统码（旧数据/测试用）');
  const systemRejected = approveDanger(chDir, l2.id, system2.code);
  ok(systemRejected.ok === false && systemRejected.code === 'COMMAND_OUTSIDE_CODE_INVALID', 'approve-danger 不再认系统码');
  addOwnerCode(chDir, { code: '112233445566', kind: 'outside', commandId: l2.id });
  const bad = approveDanger(chDir, l2.id, '000000000000');
  ok(bad.ok === false && bad.code === 'COMMAND_OUTSIDE_CODE_INVALID', '2 级错码拒绝');
  const danger2 = approveDanger(chDir, l2.id, '112233445566');
  ok(danger2.ok === true && danger2.command.dangerApproved?.codeHash, '2 级主人私聊码 → dangerApproved');
  ok(danger2.command.dangerApproved.ownerPresent === false, '2 级不要求 ownerPresent');

  // 1 级：必须先确认主人在场；缺 ownerPresent 时不消费码
  addOwnerCode(chDir, { code: '665544332211', kind: 'outside', commandId: l1.id });
  const noOwner = approveDanger(chDir, l1.id, '665544332211');
  ok(noOwner.ok === false && noOwner.code === 'COMMAND_OWNER_PRESENT_REQUIRED', '1 级缺 ownerPresent 拒绝');
  const danger1 = approveDanger(chDir, l1.id, '665544332211', { ownerPresent: true });
  ok(danger1.ok === true && danger1.command.dangerApproved?.ownerPresent === true, '1 级带 ownerPresent 放行');
  const reused = approveDanger(chDir, l1.id, '665544332211', { ownerPresent: true });
  ok(reused.ok === false && reused.code === 'COMMAND_OUTSIDE_CODE_INVALID', '12 位码用过即废，不能复用');

  // 关键节点：running → waiting_approval → running
  const running = toRunning(make({ target: 'work', goal: '1 级危险操作', risk: 'R3' }));
  const gate = requestGate(chDir, running.id, { gateId: 'pre-install', label: '安装前', by: 'work' });
  ok(gate.ok === true && gate.command.state === 'waiting_approval', 'running → waiting_approval');
  ok(gate.command.gates?.[0]?.status === 'pending', '关键节点 pending');
  const approvedGate = approveGate(chDir, running.id, 'pre-install', { approve: true, by: 'main', note: '继续' });
  ok(approvedGate.ok === true && approvedGate.command.state === 'running', '批准节点 → running');
  const gate2 = requestGate(chDir, running.id, { gateId: 'pre-enable', label: '启用前', by: 'work' });
  ok(gate2.ok === true, '第二个关键节点');
  const rejected = approveGate(chDir, running.id, 'pre-enable', { approve: false, by: 'main', note: '停' });
  ok(rejected.ok === true && rejected.command.state === 'failed', '拒绝节点 → failed');

  // 问答命令：planned → done，answer 落库
  const ask = make({ target: 'main', kind: 'ask', goal: '能否结束本轮？', question: '能否结束本轮？' });
  updateCommand(chDir, ask.id, { state: 'reviewed' }, { by: 'work' });
  updateCommand(chDir, ask.id, { state: 'planned' }, { by: 'work' });
  const answered = answerCommand(chDir, ask.id, { answer: '可以', by: 'main' });
  ok(answered.ok === true && answered.command.state === 'done' && answered.command.answer === '可以', 'ask → done + answer');

  // 字段校验（P33-R2：审阅后核心字段已冻结，字段格式校验用一张新草案单）
  const draft = make({ target: 'work', goal: '字段校验', risk: 'R1' });
  const badLevel = updateCommand(chDir, draft.id, { level: 9 }, { by: 'main' });
  ok(badLevel.ok === false && badLevel.code === 'COMMAND_LEVEL', '非法 level 拒绝');
  const badPayload = updateCommand(chDir, draft.id, { payload: 'x' }, { by: 'main' });
  ok(badPayload.ok === false && badPayload.code === 'COMMAND_PAYLOAD', '非法 payload 拒绝');

  const stored = readCommands(chDir).items.find((item) => item.id === l2.id);
  ok(stored?.level === 2 && stored?.dangerApproved?.codeHash, '新字段持久化');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-command-levels 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-command-levels 通过');
