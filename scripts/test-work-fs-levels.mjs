// R25：home_work_fs 按 3/2/1 级放行；3 级禁止出工作区，2/1 级用 dangerApproved 布尔放行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  createCommand, approveDanger,
} from '../src/subsystems/commands.js';
import { addOwnerCode } from '../src/subsystems/owner-codes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-workfs-levels-'));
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
  get(target, prop) { return prop in target ? target[prop] : () => {}; },
});

async function callWrite(routes, payload) {
  let result = null;
  body = { action: 'write', ...payload };
  await routes.workFs(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/work-fs?key=subsystem:work:test'),
    (payloadResult) => { result = payloadResult; },
  );
  return result;
}

try {
  const routes = createSocialV2HomeToolRoutes(deps);

  // 3 级：工作区外一律拒绝
  const l3 = createCommand(chDir, { target: 'work', goal: '3 级', risk: 'R1' }, { by: 'main', characterId: 'c1' }).command;
  const l3Out = await callWrite(routes, { path: path.join(outsideDir, 'l3.txt'), content: 'x', commandId: l3.id });
  ok(l3Out?.ok === false && l3Out.code === 'WORK_LEVEL_DENIED', '3 级禁止出工作区', JSON.stringify(l3Out));
  const l3In = await callWrite(routes, { path: path.join(workRoot, '_work', 'in.txt'), content: 'in', commandId: l3.id });
  ok(l3In?.ok === true, '3 级工作区内可写', JSON.stringify(l3In));

  // 2 级：没 dangerApproved → 要码；主循环用主人私聊码放行后无码写
  const l2 = createCommand(chDir, { target: 'work', goal: '2 级', risk: 'R2' }, { by: 'main', characterId: 'c1' }).command;
  const l2Need = await callWrite(routes, { path: path.join(outsideDir, 'l2.txt'), content: 'x', commandId: l2.id });
  ok(l2Need?.ok === false && l2Need.code === 'WORK_OUTSIDE_CODE_REQUIRED', '2 级未放行先要码', JSON.stringify(l2Need));
  addOwnerCode(chDir, { code: '112233445566', kind: 'outside', commandId: l2.id });
  ok(approveDanger(chDir, l2.id, '112233445566').ok, '2 级主人私聊码放行');
  const l2Ok = await callWrite(routes, { path: path.join(outsideDir, 'l2.txt'), content: 'l2 ok', commandId: l2.id });
  ok(l2Ok?.ok === true && fs.readFileSync(path.join(outsideDir, 'l2.txt'), 'utf8') === 'l2 ok', '2 级 dangerApproved 后无码写', JSON.stringify(l2Ok));

  // 1 级：ownerPresent 放行后无码写
  const l1 = createCommand(chDir, { target: 'work', goal: '1 级', risk: 'R3' }, { by: 'main', characterId: 'c1' }).command;
  addOwnerCode(chDir, { code: '665544332211', kind: 'outside', commandId: l1.id });
  ok(approveDanger(chDir, l1.id, '665544332211', { ownerPresent: true }).ok, '1 级 ownerPresent 放行');
  const l1Ok = await callWrite(routes, { path: path.join(outsideDir, 'l1.txt'), content: 'l1 ok', commandId: l1.id });
  ok(l1Ok?.ok === true && fs.readFileSync(path.join(outsideDir, 'l1.txt'), 'utf8') === 'l1 ok', '1 级 dangerApproved 后无码写', JSON.stringify(l1Ok));
} finally {
  if (oldRoot === undefined) delete process.env.GENZAI_WORKSPACE_ROOT;
  else process.env.GENZAI_WORKSPACE_ROOT = oldRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-fs-levels 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-fs-levels 通过');
