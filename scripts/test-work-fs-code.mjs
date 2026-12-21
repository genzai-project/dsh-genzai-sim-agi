// P33-R2（诊断 R-5）：home_work_fs 的 12 位码只认"主人 QQ 私聊入站"的 owner-code。
//
// 旧 R18 测试钉的是"命令单本地生成的 12 位码直接可用"——那正是 R-5 的洞：
// 系统码被写进工作会话提示词，工作可以自持自用，提示词注入即可绕。
// 现在：系统码一律不认；只认 kind=outside、绑定本命令的 owner-code（消费即废）；
// 1 级还要 approve-danger 记录的 ownerPresent。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import { createCommand, issueOutsideCode, approveDanger } from '../src/subsystems/commands.js';
import { addOwnerCode, listOwnerCodes } from '../src/subsystems/owner-codes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-workfs-code-'));
const chDir = path.join(tmp, 'character');
const workRoot = path.join(tmp, 'workspace');
const outsideDir = path.join(tmp, 'outside');
fs.mkdirSync(chDir, { recursive: true });
fs.mkdirSync(workRoot, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
const oldRoot = process.env.GENZAI_WORKSPACE_ROOT;
process.env.GENZAI_WORKSPACE_ROOT = workRoot;

let body = {};
const deps = new Proxy({
  principalFor: () => ({ id: 'work', kind: 'subsystem', key: 'subsystem:work:test' }),
  currentCharacterDir: () => chDir,
  readBody: async () => body,
}, {
  get(target, prop) {
    if (prop in target) return target[prop];
    return () => {};
  },
});

try {
  const routes = createSocialV2HomeToolRoutes(deps);
  async function callWrite(payload) {
    let captured = null;
    body = payload;
    await routes.workFs(
      { headers: { 'x-agent-token': 't' } },
      {},
      new URL('http://x/api/socialV2/work-fs?key=subsystem:work:test'),
      (payloadResult) => { captured = payloadResult; },
    );
    return captured;
  }

  const created = createCommand(chDir, { target: 'work', goal: 'outside write', outside: true, risk: 'R2' }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true, '建 2 级工作命令');
  const commandId = created.command.id;
  const target = path.join(outsideDir, 'outside.txt');

  // 1) 系统码（命令单本地生成）不再被 workFs 接受
  const systemCode = issueOutsideCode(chDir, commandId, { ttlMs: 60_000 });
  ok(systemCode.ok === true && /^\d{12}$/.test(systemCode.code), '兼容：仍能生成系统码（旧数据/测试用）');
  const systemTry = await callWrite({ action: 'write', path: target, content: 'x', commandId, code: systemCode.code });
  ok(systemTry?.ok === false && systemTry.code === 'WORK_OUTSIDE_CODE_INVALID', '系统码不再被 workFs 接受（R-5 的核心）', JSON.stringify(systemTry));
  ok(fs.existsSync(target) === false, '系统码不落盘');

  // 2) 没有任何码 → REQUIRED（引导主人私聊发码）
  const none = await callWrite({ action: 'write', path: target, content: 'x', commandId });
  ok(none?.ok === false && none.code === 'WORK_OUTSIDE_CODE_REQUIRED', '没有主人码 → 403 REQUIRED', JSON.stringify(none));

  // 3) 主人私聊码（绑定本命令）→ 成功，且消费后失效
  const ownerCode = '112233445566';
  addOwnerCode(chDir, { code: ownerCode, kind: 'outside', commandId });
  const byCode = await callWrite({ action: 'write', path: target, content: 'owner code ok', commandId, code: ownerCode });
  ok(byCode?.ok === true, '主人私聊码 → 工作区外写成功', JSON.stringify(byCode));
  ok(fs.readFileSync(target, 'utf8') === 'owner code ok', '内容写入正确');
  ok(listOwnerCodes(chDir).some((item) => item.code === ownerCode) === false, '码用后即消费');

  // 4) 同一条码再用 → INVALID
  const reuse = await callWrite({ action: 'write', path: target, content: 'reuse', commandId, code: ownerCode });
  ok(reuse?.ok === false && reuse.code === 'WORK_OUTSIDE_CODE_INVALID', '同一 12 位码不能二次使用', JSON.stringify(reuse));

  // 5) 工作不需要知道码：主人码到位后不传 code 也能自动消费（并且能删文件）
  const autoCode = '665544332211';
  addOwnerCode(chDir, { code: autoCode, kind: 'outside', commandId });
  const auto = await callWrite({ action: 'delete', path: target, commandId });
  ok(auto?.ok === true, '主人码到位后不传 code → 自动消费并放行', JSON.stringify(auto));
  ok(fs.existsSync(target) === false, 'delete 已执行');
  ok(listOwnerCodes(chDir).some((item) => item.code === autoCode) === false, '自动消费的码同样失效');

  // 6) 1 级：只有主人码不够，必须有 approve-danger 记录的 ownerPresent
  const l1 = createCommand(chDir, { target: 'work', goal: '1 级工作区外', risk: 'R3' }, { by: 'main', characterId: 'c1' }).command;
  const l1Code = '998877665544';
  addOwnerCode(chDir, { code: l1Code, kind: 'outside', commandId: l1.id });
  const l1Target = path.join(outsideDir, 'l1.txt');
  const l1OnlyCode = await callWrite({ action: 'write', path: l1Target, content: 'x', commandId: l1.id });
  ok(l1OnlyCode?.ok === false && l1OnlyCode.code === 'COMMAND_OWNER_PRESENT_REQUIRED', '1 级只有主人码 → 403 OWNER_PRESENT_REQUIRED', JSON.stringify(l1OnlyCode));
  ok(fs.existsSync(l1Target) === false, '1 级缺 ownerPresent 不落盘');
  const noOwner = approveDanger(chDir, l1.id, l1Code);
  ok(noOwner.ok === false && noOwner.code === 'COMMAND_OWNER_PRESENT_REQUIRED', 'approve-danger 缺 ownerPresent 拒绝');
  const approved = approveDanger(chDir, l1.id, l1Code, { ownerPresent: true });
  ok(approved.ok === true && approved.command.dangerApproved?.ownerPresent === true, 'approve-danger + 主人私聊码 → ownerPresent 记录');
  const l1Write = await callWrite({ action: 'write', path: l1Target, content: 'l1 ok', commandId: l1.id });
  ok(l1Write?.ok === true, '1 级放行后无码写', JSON.stringify(l1Write));

  // 7) 不属于这个命令的码不能用（code 绑定的是另一张单）
  const other = createCommand(chDir, { target: 'work', goal: '另一个任务', risk: 'R2' }, { by: 'main', characterId: 'c1' }).command;
  const foreign = '123456789012';
  addOwnerCode(chDir, { code: foreign, kind: 'outside', commandId: other.id });
  const wrongTask = await callWrite({ action: 'write', path: path.join(outsideDir, 'wrong.txt'), content: 'x', commandId, code: foreign });
  ok(wrongTask?.ok === false && wrongTask.code === 'WORK_OUTSIDE_CODE_INVALID', '别的命令的码不能用于本命令', JSON.stringify(wrongTask));
} finally {
  if (oldRoot === undefined) delete process.env.GENZAI_WORKSPACE_ROOT;
  else process.env.GENZAI_WORKSPACE_ROOT = oldRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-fs-code 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-fs-code 通过');
