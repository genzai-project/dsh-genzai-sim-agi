// 四子系统核心：注册表 / 身份令牌 / 权限 / 请求队列 / 命令状态机 / 运行态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionKeyFor, parseSubsystemKey, subsystemWorkspacePath, formatSessionTitle } from '../src/subsystems/registry.js';
import { shouldWakeMainForMemory, normalizeHeartbeatMs } from '../src/subsystems/memory-gate.js';
import { scanMemoryText } from '../src/character-home-guard.js';
import { issuePrincipalToken, verifyPrincipalToken, principalForKey, tokenFor } from '../src/subsystems/principal.js';
import { can, requireCapability } from '../src/subsystems/capabilities.js';
import { addInnerRequest, readInnerRequests, resolveInnerRequest } from '../src/subsystems/requests.js';
import { createCommand, updateCommand, listCommands, cancelCommand, commandsPath, issueApprovalCode, approveCommand } from '../src/subsystems/commands.js';
import { readSubsystemState, patchSubsystemState, readDesired, patchDesired, appendSubsystemAudit } from '../src/subsystems/state.js';
import { addOwnerCode, peekOwnerCode, consumeOwnerCode } from '../src/subsystems/owner-codes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-subsystems-'));
try {
  ok(sessionKeyFor('main') === 'subsystem:main', '主循环 key');
  ok(sessionKeyFor('work', 't1') === 'subsystem:work:t1', '工作 key 带 taskId');
  ok(parseSubsystemKey('subsystem:work:t1')?.taskId === 't1', '解析工作 taskId');
  ok(parseSubsystemKey('bili')?.id === 'bili', '解析 bili');
  ok(parseSubsystemKey('group:123')?.kind === 'qq', '解析 QQ 群');
  ok(subsystemWorkspacePath('C:/proj', 'main').includes('main-agents') && !subsystemWorkspacePath('C:/proj', 'main').includes('.dsh'), '主循环工作区在项目内');
  ok(formatSessionTitle('小鲸鱼', Date.UTC(2026, 10, 14, 8, 0, 0)).startsWith('小鲸鱼 · 2026-11-14'), '会话标题=角色名+时间');

  const token = issuePrincipalToken(tmp, 'main');
  ok(/^[a-f0-9]{48}$/.test(token), '主循环令牌 48 hex');
  ok(issuePrincipalToken(tmp, 'main') === token, '重复取令牌稳定');
  ok(verifyPrincipalToken(tmp, 'main', token) === true, '令牌校验通过');
  ok(verifyPrincipalToken(tmp, 'main', 'bad') === false, '错误令牌拒绝');
  ok(tokenFor(tmp, 'main') === token, 'tokenFor 读到');
  ok(principalForKey('subsystem:main', token, { characterDir: tmp })?.id === 'main', 'principalForKey main');
  ok(principalForKey('subsystem:main', token, { characterDir: tmp, qqTokenOk: () => false })?.id === 'main', '子系统令牌不依赖 QQ');
  ok(principalForKey('group:1', 'qqtoken', { characterDir: tmp, qqTokenOk: (key, t) => key === 'group:1' && t === 'qqtoken' })?.id === 'qq', 'QQ 令牌走 qqTokenOk');
  ok(principalForKey('subsystem:main', '', { characterDir: tmp }) === null, '空令牌拒绝');

  const main = { id: 'main' };
  const qq = { id: 'qq' };
  const work = { id: 'work' };
  ok(can(main, 'inner.write') === true, '主循环能写内心');
  ok(can(qq, 'inner.write') === false, 'QQ 不能写内心');
  ok(can(qq, 'inner.request') === true, 'QQ 能提交请求');
  ok(can(work, 'memory.read.all') === true, '工作能读全部记忆');
  ok(can(main, 'memory.access.review') === true, '主循环能审阅跨会话申请');
  ok(can(qq, 'memory.access.review') === false, 'QQ 不能审阅跨会话申请');
  ok(can(work, 'memory.access.review') === false, '工作不能审阅跨会话申请');
  ok(can(work, 'qq.send') === false, '工作不能发 QQ');
  ok(can(qq, 'subsystem.request') === true, 'QQ 能申请子系统启停');
  ok(can(qq, 'work.request') === true && can(qq, 'work.execute') === false, 'QQ 能申请工作但不能执行');
  ok(can(qq, 'subsystem.start') === false, 'QQ 不能直接启停');
  ok(normalizeHeartbeatMs(60000) === 60000 && normalizeHeartbeatMs(900000) === 900000
    && normalizeHeartbeatMs(1800000) === 1800000, '心跳接受 60～1800 秒');
  ok(normalizeHeartbeatMs(1) === 300000 && normalizeHeartbeatMs(1800001) === 300000, '心跳越界回落默认 5 分钟');
  ok(shouldWakeMainForMemory({ revision: 2, lastRevision: 1, lastKind: 'long', lastSource: 'qq' }).wake === true, '长时记忆立即唤醒');
  ok(shouldWakeMainForMemory({ revision: 2, lastRevision: 1, lastKind: 'short', lastSource: 'qq' }).wake === false, 'QQ 短时聊天不立即唤醒');
  ok(shouldWakeMainForMemory({ revision: 2, lastRevision: 1, lastKind: 'short', lastSource: 'work' }).wake === true, '工作记忆立即唤醒');
  ok(shouldWakeMainForMemory({ revision: 2, lastRevision: 1, lastKind: 'short', lastSource: 'qq', heartbeatDue: true }).reason === 'heartbeat', '心跳到期唤醒');
  ok(scanMemoryText('正常记忆') === null, '正常记忆通过');
  // P58-memory-fix1：工具包装标签是传输残留，不再整条拒绝，而是剥掉后照常通过（正文保留）。
  ok(scanMemoryText('x </review><parameter name="thought">y') === null, '工具标签残片剥掉后通过（不再卡死写入）');
  ok(scanMemoryText('</parameter>')?.code === 'MEMORY_EMPTY', '只剩标签的正文 → MEMORY_EMPTY');
  ok(can(qq, 'skill.grant') === false, 'QQ 不能授权技巧');
  ok(requireCapability(work, 'subsystem.start').ok === false, '工作不能启停子系统');

  const req = addInnerRequest(tmp, { from: 'qq', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: 'test' });
  ok(req.ok === true && req.request.status === 'pending', '请求入队');
  ok(readInnerRequests(tmp, { status: 'pending' }).items.length === 1, '请求可读');
  const resolved = resolveInnerRequest(tmp, req.request.id, { status: 'applied', by: 'main' });
  ok(resolved.ok === true && resolved.request.status === 'applied', '请求可处理');
  ok(resolveInnerRequest(tmp, req.request.id, { status: 'rejected', by: 'main' }).ok === false, '已处理请求不能重复处理');
  ok(addInnerRequest(tmp, { from: 'qq', kind: 'bad', changes: {} }).ok === false, '非法请求类型拒绝');

  const created = createCommand(tmp, { target: 'work', goal: '改一个文件', risk: 'R1', files: ['a.txt'] }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true && created.command.state === 'draft', '命令创建为 draft');
  ok(created.command.id.startsWith('cmd-'), '命令 id 形状');
  const id = created.command.id;
  ok(updateCommand(tmp, id, { state: 'reviewed' }, { by: 'main' }).ok === true, 'draft→reviewed');
  ok(updateCommand(tmp, id, { state: 'owner_approved' }, { by: 'main' }).ok === false, '主循环不能代替主人批准');
  ok(updateCommand(tmp, id, { state: 'owner_approved' }, { by: 'owner' }).ok === true, '主人批准');
  ok(updateCommand(tmp, id, { state: 'planned', plan: '先读后写' }, { by: 'work' }).ok === true, '工作写计划');
  ok(updateCommand(tmp, id, { state: 'main_approved' }, { by: 'main' }).ok === false, 'main_approved 必须走验证码');
  const issued = issueApprovalCode(tmp, id);
  ok(issued.ok === true && /^\d{6}$/.test(issued.code), '工作会话生成验证码');
  ok(approveCommand(tmp, id, '000000', { by: 'main' }).ok === false, '错码不能批准');
  ok(approveCommand(tmp, id, issued.code, { by: 'main' }).ok === true, '主循环带码同意计划');
  ok(updateCommand(tmp, id, { state: 'running' }, { by: 'system' }).ok === true, '系统开始执行');
  ok(updateCommand(tmp, id, { state: 'done', result: { ok: true, summary: 'ok' } }, { by: 'work' }).ok === true, '工作写结果');
  ok(updateCommand(tmp, id, { state: 'running' }, { by: 'work' }).ok === false, '终态不能再流转');
  const draft2 = createCommand(tmp, { target: 'work', goal: '第二个', risk: 'R1' }, { by: 'main' });
  const beforeVersion = draft2.command.draftVersion;
  updateCommand(tmp, draft2.command.id, { files: ['b.txt'] }, { by: 'main' });
  const after = listCommands(tmp).find((item) => item.id === draft2.command.id);
  ok(after.draftVersion > beforeVersion, '草案核心字段变化会递增 draftVersion');
  ok(cancelCommand(tmp, draft2.command.id, { by: 'main' }).ok === true, '主循环可取消');
  ok(fs.existsSync(commandsPath(tmp)), 'commands.json 落盘');

  const st0 = readSubsystemState(tmp, 'c1');
  ok(st0.version === 1, 'state 默认');
  const st1 = patchSubsystemState(tmp, 'c1', (state) => { state.lastMainError = 'x'; return state; });
  ok(st1.lastMainError === 'x' && readSubsystemState(tmp, 'c1').lastMainError === 'x', 'state 可写可读');
  const desired = patchDesired(tmp, 'bili', { desired: true, by: 'main' });
  ok(desired.targets.bili.desired === true && readDesired(tmp).targets.bili.desired === true, 'desired 可写可读');
  ok(appendSubsystemAudit(tmp, { action: 'test', by: 'main' }) === true, '审计可追加');
  ok(fs.existsSync(path.join(tmp, 'subsystems', 'audit.jsonl')), '审计文件落盘');
  const code6 = addOwnerCode(tmp, { code: '123456', kind: 'plan', commandId: 'cmd-t' });
  ok(code6.ok === true && peekOwnerCode(tmp)?.code === '123456', '6 位主人码入站可读');
  ok(consumeOwnerCode(tmp, code6.item.id).ok === true && !peekOwnerCode(tmp), '主人码消费一次');
  ok(addOwnerCode(tmp, { code: '123', kind: 'plan' }).ok === false, '非法长度主人码被拒');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystems-core 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystems-core 通过');
