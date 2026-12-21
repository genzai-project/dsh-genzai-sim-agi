// R24：工作 v2 状态机——审阅 → 计划 → 6 位码 → 2/1 级 12 位码 → 执行 → 关键节点。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import {
  createCommand, readCommands, updateCommand, reviewCommand, approveCommand,
  approveDanger, requestGate, approveGate,
} from '../src/subsystems/commands.js';
import { addOwnerCode } from '../src/subsystems/owner-codes.js';
import { patchSubsystemState } from '../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
function makeCtx() {
  const calls = [];
  const existing = new Set();
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); if (!existing.has(id)) throw new Error('not found'); },
    create: async (params) => { calls.push(['create', params]); existing.add(params.sessionId); },
    prompt: async (params) => { calls.push(['prompt', params]); return { ok: true }; },
    cancel: async () => {},
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { workspace: { workspaceId: 'ws-work' } }; },
    rename: async () => {},
    archiveSession: async () => { calls.push(['archive']); },
  };
  return { calls, get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null) };
}
function lastPrompt(ctx) {
  return ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '';
}
function lastPreset(ctx) {
  return ctx.calls.filter(([kind]) => kind === 'create').at(-1)?.[1]?.agentPreset ?? '';
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-work-v2-'));
try {
  const config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: false }, qq: { enabled: false }, bili: { enabled: false },
      work: { enabled: true, allowedRoots: ['_work'], maxFiles: 5, maxCommands: 3, codeTtlMs: 300000, commandTimeoutMs: 30000 },
    },
  };
  const ctx = makeCtx();
  const supervisor = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: tmp }),
    characterPaths: () => ({ dir: tmp }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => ({ running: false }),
  });
  fs.mkdirSync(path.join(tmp, '_work'), { recursive: true });
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const l2Source = path.join(outsideDir, 'l2.txt');
  const l1Source = path.join(outsideDir, 'l1.txt');
  fs.writeFileSync(l2Source, 'old l2', 'utf8');
  fs.writeFileSync(l1Source, 'old l1', 'utf8');

  // 3 级：审阅 → 计划 → 6 位码 → 执行
  const c3 = createCommand(tmp, { target: 'work', goal: '工作区内写小工具', risk: 'R1' }, { by: 'main', characterId: 'c1' }).command;
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('审阅阶段'), '3 级先审阅', lastPrompt(ctx).slice(0, 160));
  ok(lastPreset(ctx) === 'genzai-work', '3 级用 genzai-work preset', lastPreset(ctx));
  ok(reviewCommand(tmp, c3.id, { ok: true, reasons: ['路径合规'], by: 'work' }).ok, '审阅通过 → reviewed');
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('计划阶段'), '审阅后进计划', lastPrompt(ctx).slice(0, 160));
  updateCommand(tmp, c3.id, { state: 'planned', plan: '写一个 note' }, { by: 'work' });
  await supervisor.reconcile();
  const code3 = /【验证码】(\d{6})/.exec(lastPrompt(ctx))?.[1] ?? '';
  ok(code3.length === 6, '3 级生成 6 位码');
  ok(!lastPrompt(ctx).includes('【工作区外码】'), '3 级不生成 12 位码');
  approveCommand(tmp, c3.id, code3, { by: 'main' });
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('已批准，可开始执行'), '3 级批准后执行', lastPrompt(ctx).slice(0, 160));
  ok(readCommands(tmp).items.find((i) => i.id === c3.id)?.state === 'running', '3 级执行中 running');
  updateCommand(tmp, c3.id, { state: 'done', result: { ok: true, summary: '好了' } }, { by: 'work' });
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((i) => i.id === c3.id)?.state === 'done', '3 级完成');

  // 2 级：6 位后还要 12 位
  const c2 = createCommand(tmp, { target: 'work', goal: '工作区外安全改文件', risk: 'R2', files: [l2Source] }, { by: 'main', characterId: 'c1' }).command;
  await supervisor.reconcile();
  ok(lastPreset(ctx) === 'genzai-work-safe', '2 级用 genzai-work-safe preset', lastPreset(ctx));
  ok(lastPrompt(ctx).includes('已备份到') && lastPrompt(ctx).includes('l2.txt'), '2 级工作区外文件已备份', lastPrompt(ctx).slice(0, 200));
  reviewCommand(tmp, c2.id, { ok: true, by: 'work' });
  await supervisor.reconcile();
  updateCommand(tmp, c2.id, { state: 'planned', plan: '先备份再改' }, { by: 'work' });
  await supervisor.reconcile();
  const code2 = /【验证码】(\d{6})/.exec(lastPrompt(ctx))?.[1] ?? '';
  ok(code2.length === 6, '2 级生成 6 位码');
  approveCommand(tmp, c2.id, code2, { by: 'main' });
  await supervisor.reconcile();
  // P33-R2（R-5）：12 位码不再进工作提示词，只提示"等主人私聊发码"。
  ok(!/【工作区外码】\s*\d{12}/.test(lastPrompt(ctx)), '2 级批准后不再把 12 位码写进提示词', lastPrompt(ctx).slice(0, 240));
  ok(/私聊/.test(lastPrompt(ctx)) && /12 位/.test(lastPrompt(ctx)), '2 级提示主人私聊发 12 位码', lastPrompt(ctx).slice(0, 240));
  addOwnerCode(tmp, { code: '112233445566', kind: 'outside', commandId: c2.id });
  const badDanger = approveDanger(tmp, c2.id, '000000000000');
  ok(badDanger.ok === false, '2 级错码拒绝');
  ok(approveDanger(tmp, c2.id, '112233445566').ok, '2 级主人私聊码放行');
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('已批准，可开始执行'), '2 级危险码后执行', lastPrompt(ctx).slice(0, 160));
  ok(readCommands(tmp).items.find((i) => i.id === c2.id)?.state === 'running', '2 级 running');
  updateCommand(tmp, c2.id, { state: 'done', result: { ok: true, summary: '2 级好了' } }, { by: 'work' });
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((i) => i.id === c2.id)?.state === 'done', '2 级完成');

  // 1 级：ownerPresent + 关键节点
  const c1 = createCommand(tmp, { target: 'work', goal: '安装插件', risk: 'R3', files: [l1Source] }, { by: 'main', characterId: 'c1' }).command;
  await supervisor.reconcile();
  ok(lastPreset(ctx) === 'genzai-work-danger', '1 级用 genzai-work-danger preset', lastPreset(ctx));
  ok(lastPrompt(ctx).includes('已备份到') && lastPrompt(ctx).includes('l1.txt'), '1 级工作区外文件已备份', lastPrompt(ctx).slice(0, 200));
  reviewCommand(tmp, c1.id, { ok: true, by: 'work' });
  await supervisor.reconcile();
  updateCommand(tmp, c1.id, { state: 'planned', plan: '先备份再装' }, { by: 'work' });
  await supervisor.reconcile();
  const code1 = /【验证码】(\d{6})/.exec(lastPrompt(ctx))?.[1] ?? '';
  approveCommand(tmp, c1.id, code1, { by: 'main' });
  await supervisor.reconcile();
  ok(!/【工作区外码】\s*\d{12}/.test(lastPrompt(ctx)), '1 级也不把 12 位码写进提示词', lastPrompt(ctx).slice(0, 240));
  addOwnerCode(tmp, { code: '665544332211', kind: 'outside', commandId: c1.id });
  const noOwner = approveDanger(tmp, c1.id, '665544332211');
  ok(noOwner.ok === false && noOwner.code === 'COMMAND_OWNER_PRESENT_REQUIRED', '1 级缺 ownerPresent 拒绝');
  ok(approveDanger(tmp, c1.id, '665544332211', { ownerPresent: true }).ok, '1 级带 ownerPresent 放行');
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('1 级') && lastPrompt(ctx).includes('最后 done/failed') === false, '1 级执行提示含关键节点要求', lastPrompt(ctx).slice(0, 240));

  // 主循环失联：1 级自动暂停在 main-offline 关键节点
  patchSubsystemState(tmp, 'c1', (state) => {
    state.mainWaitingSince = 0;
    state.mainLastEventAt = Date.now() - 200000;
    return state;
  });
  await supervisor.reconcile();
  const paused = readCommands(tmp).items.find((i) => i.id === c1.id);
  ok(paused?.state === 'waiting_approval' && paused.gates?.some((g) => g.id === 'main-offline'), '1 级主循环失联自动暂停', JSON.stringify(paused?.gates));
  ok(approveGate(tmp, c1.id, 'main-offline', { approve: true, by: 'main', note: '主循环回来了' }).ok, '主循环恢复后批准暂停节点');
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('已批准，可开始执行'), '恢复后继续执行', lastPrompt(ctx).slice(0, 160));

  const gate = requestGate(tmp, c1.id, { gateId: 'pre-install', label: '安装前', by: 'work' });
  ok(gate.ok === true, '1 级关键节点请求');
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((i) => i.id === c1.id)?.state === 'waiting_approval', '关键节点等待中');
  ok(approveGate(tmp, c1.id, 'pre-install', { approve: true, by: 'main', note: '继续' }).ok, '主循环批准关键节点');
  await supervisor.reconcile();
  ok(lastPrompt(ctx).includes('已批准，可开始执行'), '关键节点后继续执行', lastPrompt(ctx).slice(0, 160));
  updateCommand(tmp, c1.id, { state: 'done', result: { ok: true, summary: '1 级好了' } }, { by: 'work' });
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((i) => i.id === c1.id)?.state === 'done', '1 级完成');

  // 审阅不通过：停会话，命令留给主循环
  const bad = createCommand(tmp, { target: 'work', goal: '不合规任务', risk: 'R3' }, { by: 'main', characterId: 'c1' }).command;
  await supervisor.reconcile();
  reviewCommand(tmp, bad.id, { ok: false, reasons: ['等级不匹配'], by: 'work' });
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((i) => i.id === bad.id)?.state === 'reviewed', '审阅不通过停在 reviewed');
  ok(String(supervisor.status().work.error).includes('审阅未通过'), '状态显示审阅未通过', JSON.stringify(supervisor.status().work));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-flow-v2 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-flow-v2 通过');
