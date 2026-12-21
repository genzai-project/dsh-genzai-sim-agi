// R8：工作会话按 main_approved 任务启动；验证码只进工作 prompt；批准后执行；完成后停会话。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createCommand, updateCommand, approveCommand, readCommands } from '../../../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeCtx() {
  const calls = [];
  let existing = false;
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); if (!existing) throw new Error('not found'); },
    create: async (params) => { calls.push(['create', params]); existing = true; },
    prompt: async (params) => { calls.push(['prompt', params]); return { ok: true }; },
    cancel: async (params) => { calls.push(['cancel', params]); return { ok: true }; },
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-work' } }; },
    rename: async () => {},
    archiveSession: async () => { calls.push(['archive']); },
  };
  return {
    calls,
    get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-work-subsystem-'));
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

  const created = createCommand(tmp, { target: 'work', goal: '在 _work 里写一个说明', risk: 'R1', files: ['note.txt'], verify: ['type note.txt'] }, { by: 'main', characterId: 'c1' });
  ok(created.ok, '创建命令');
  fs.mkdirSync(path.join(tmp, '_work'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '_work', 'note.txt'), 'old', 'utf8');
  updateCommand(tmp, created.command.id, { state: 'reviewed' }, { by: 'main' });
  updateCommand(tmp, created.command.id, { state: 'owner_approved' }, { by: 'owner' });
  updateCommand(tmp, created.command.id, { state: 'planned' }, { by: 'work' });

  const first = await supervisor.reconcile();
  ok(first.work.running === true, '工作会话启动');
  const prompt1 = ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '';
  const code = /【验证码】(\d{6})/.exec(prompt1)?.[1] ?? '';
  ok(code.length === 6, '工作 prompt 里有 6 位验证码', prompt1.slice(0, 300));
  ok(prompt1.includes('写前备份') && prompt1.includes('_work'), 'prompt 含备份/允许目录');
  ok(prompt1.includes('已备份到') && prompt1.includes('note.txt'), '写前备份已落到任务目录');
  ok(fs.existsSync(path.join(tmp, '_work', created.command.id, 'backups')) || prompt1.includes('已备份到'), '备份目录存在');
  ok(prompt1.includes('待主人验证码批准'), '未批准时不许执行');
  const stillPlanned = readCommands(tmp).items.find((item) => item.id === created.command.id);
  ok(stillPlanned.state === 'planned', '有验证码但状态还是 planned');

  const approved = approveCommand(tmp, created.command.id, code, { by: 'main' });
  ok(approved.ok === true && approved.command.state === 'main_approved', '带码批准到 main_approved');

  await supervisor.reconcile();
  const prompt2 = ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '';
  ok(prompt2.includes('已批准，可开始执行'), '批准后工作会话收到执行指令', prompt2.slice(0, 400));
  const running = readCommands(tmp).items.find((item) => item.id === created.command.id);
  ok(running.state === 'running', '会话投递后状态 running');

  updateCommand(tmp, created.command.id, { state: 'done', result: { ok: true, summary: '写好了', artifacts: ['note.txt'] } }, { by: 'work' });
  const afterDone = await supervisor.reconcile();
  ok(afterDone.work.running === false, '任务完成后停工作会话');
  ok(readCommands(tmp).items.find((item) => item.id === created.command.id).state === 'done', '结果保留 done');

  // 开关关闭：正在跑的任务标 failed，会话停
  const second = createCommand(tmp, { target: 'work', goal: '第二个任务', risk: 'R1' }, { by: 'main', characterId: 'c1' });
  updateCommand(tmp, second.command.id, { state: 'reviewed' }, { by: 'main' });
  updateCommand(tmp, second.command.id, { state: 'owner_approved' }, { by: 'owner' });
  updateCommand(tmp, second.command.id, { state: 'planned' }, { by: 'work' });
  const issued = (await supervisor.reconcile(), readCommands(tmp).items.find((item) => item.id === second.command.id));
  ok(issued.state === 'planned', '第二个任务先停在 planned');
  const code2 = /【验证码】(\d{6})/.exec(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '')?.[1] ?? '';
  approveCommand(tmp, second.command.id, code2, { by: 'main' });
  await supervisor.reconcile();
  ok(readCommands(tmp).items.find((item) => item.id === second.command.id).state === 'running', '第二个任务 running');
  config.subsystems.work.enabled = false;
  const afterOff = await supervisor.reconcile();
  ok(afterOff.work.running === false, '关开关停工作会话');
  ok(readCommands(tmp).items.find((item) => item.id === second.command.id).state === 'failed', '关开关把 running 标 failed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-work 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-work 通过');
