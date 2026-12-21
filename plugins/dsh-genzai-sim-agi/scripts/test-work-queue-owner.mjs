#!/usr/bin/env node
// P58-R12：工作任务归属（共用 _work 工作区；队首属于谁就用谁的目录/人格）。
//
// 钉住：
// 1. 命令表按角色目录天然隔离；A 派单 → 工作会话 genzai-work-<A>-<任务>、prompt 用 A 的名字。
// 2. `_work/tasks/<代号>/owner.json` 写 {characterId, characterName, createdAt}。
// 3. A 跑完 → B 接着跑（共享工作区里 A/B 的任务目录互不冲突）。
// 4. 旧命令没有 characterId → 回退到命令所在目录的角色。
//
// 不启动 DSH；临时目录只用 %TEMP%/genzai-*。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createCommand, updateCommand, approveCommand, readCommands } from '../../../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

function makeCtx() {
  const calls = [];
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); throw new Error('session not found'); },
    create: async (params) => { calls.push(['create', params]); },
    prompt: async (params) => { calls.push(['prompt', params]); return { ok: true }; },
    cancel: async (params) => { calls.push(['cancel', params]); },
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

function advanceToPlanned(dir, id) {
  updateCommand(dir, id, { state: 'reviewed' }, { by: 'main' });
  updateCommand(dir, id, { state: 'owner_approved' }, { by: 'owner' });
  updateCommand(dir, id, { state: 'planned' }, { by: 'work' });
}

function codeOf(text) {
  return /【验证码】(\d{6})/.exec(String(text ?? ''))?.[1] ?? '';
}

function lastPrompt(ctx) {
  return String(ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).at(-1)?.content?.[0]?.text ?? '');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-work-owner-'));
const dirA = path.join(tmp, 'char-a');
const dirB = path.join(tmp, 'char-b');
try {
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false },
      work: { enabled: true, allowedRoots: ['_work'], maxFiles: 5, maxCommands: 3, codeTtlMs: 300000, commandTimeoutMs: 30000 },
      paint: { enabled: false },
    },
  };
  const characters = [
    { id: 'char-a', name: '角色甲', dir: dirA },
    { id: 'char-b', name: '角色乙', dir: dirB },
  ];
  const ctx = makeCtx();
  const supervisor = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => characters[1], // 当前角色是 B
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: characters.find((item) => item.id === id)?.dir || '' }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => ({ running: false }),
  });

  const a = createCommand(dirA, { target: 'work', goal: '甲的任务', taskCode: 'alpha', risk: 'R1' }, { by: 'main', characterId: 'char-a' });
  advanceToPlanned(dirA, a.command.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const b = createCommand(dirB, { target: 'work', goal: '乙的任务', taskCode: 'beta', risk: 'R1' }, { by: 'main', characterId: 'char-b' });
  advanceToPlanned(dirB, b.command.id);

  // 1) A 先接单（3 级任务：先发 6 位码，批过才进执行）。
  const first = await supervisor.reconcile();
  const textA = lastPrompt(ctx);
  const codeA = codeOf(textA);
  ok(first.work.running === true, 'A 的任务先被接起');
  ok(String(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.sessionId || '').startsWith('genzai-work-char-a-'), 'A 的工作会话属于 A', String(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.sessionId));
  ok(textA.includes('角色甲') && textA.includes('甲的任务'), '工作 prompt 用 A 的名字和目标', textA.slice(0, 180));
  ok(codeA.length === 6, 'A 的任务单带 6 位码');
  const ownerAFile = path.join(tmp, '_work', 'tasks', 'alpha', 'owner.json');
  ok(fs.existsSync(ownerAFile), 'A 的任务目录写了 owner.json', ownerAFile);
  const ownerA = JSON.parse(fs.readFileSync(ownerAFile, 'utf8'));
  ok(ownerA.characterId === 'char-a' && ownerA.characterName === '角色甲' && ownerA.createdAt, 'owner.json 归属 A', JSON.stringify(ownerA));
  ok(readCommands(dirB).items.find((item) => item.id === b.command.id)?.state === 'planned', 'B 的命令排队');
  const owners = Array.isArray(first.work.queueByOwner) ? first.work.queueByOwner : [];
  const ownerRowA = owners.find((row) => row.characterId === 'char-a');
  const ownerRowB = owners.find((row) => row.characterId === 'char-b');
  ok(ownerRowA?.running === 1 && ownerRowA?.queued === 0, 'queueByOwner：A running 1', JSON.stringify(owners));
  ok(ownerRowB?.running === 0 && ownerRowB?.queued === 1, 'queueByOwner：B queued 1', JSON.stringify(owners));

  // 批 A 的计划码 → 执行 → running。
  const approvedA = approveCommand(dirA, a.command.id, codeA, { by: 'main' });
  ok(approvedA.ok === true, 'A 的计划码批过', JSON.stringify(approvedA).slice(0, 160));
  await supervisor.reconcile();
  ok(readCommands(dirA).items.find((item) => item.id === a.command.id)?.state === 'running', 'A 的命令置 running');

  // 2) A 完成 → B 接着跑；任务目录分别为 alpha / beta，互不覆盖。
  const doneA = updateCommand(dirA, a.command.id, { state: 'done', result: { ok: true, summary: '甲好了' } }, { by: 'work' });
  ok(doneA.ok === true, 'A 回写 done', JSON.stringify(doneA).slice(0, 160));
  const second = await supervisor.reconcile();
  const textB = lastPrompt(ctx);
  const codeB = codeOf(textB);
  ok(second.work.running === true, 'A 完成后 B 接着跑');
  ok(String(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.sessionId || '').startsWith('genzai-work-char-b-'), 'B 的工作会话属于 B', String(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.sessionId));
  ok(textB.includes('角色乙') && textB.includes('乙的任务'), '工作 prompt 用 B 的名字和目标', textB.slice(0, 180));
  ok(codeB.length === 6, 'B 的任务单带 6 位码');
  const ownerBFile = path.join(tmp, '_work', 'tasks', 'beta', 'owner.json');
  ok(fs.existsSync(ownerBFile), 'B 的任务目录写了 owner.json');
  const ownerB = JSON.parse(fs.readFileSync(ownerBFile, 'utf8'));
  ok(ownerB.characterId === 'char-b' && ownerB.characterName === '角色乙', 'owner.json 归属 B', JSON.stringify(ownerB));
  ok(path.resolve(ownerAFile) !== path.resolve(ownerBFile), '共享工作区里 A/B 任务目录不冲突');
  approveCommand(dirB, b.command.id, codeB, { by: 'main' });
  await supervisor.reconcile();
  ok(readCommands(dirB).items.find((item) => item.id === b.command.id)?.state === 'running', 'B 的命令置 running');

  // 3) 旧命令没有 characterId → 回退到命令所在目录的角色（B）。
  updateCommand(dirB, b.command.id, { state: 'done', result: { ok: true, summary: '乙好了' } }, { by: 'work' });
  const legacy = createCommand(dirB, { target: 'work', goal: '旧格式任务', taskCode: 'legacy', risk: 'R1' }, { by: 'main' });
  ok(legacy.command.characterId === '', '旧工作命令没有 characterId');
  advanceToPlanned(dirB, legacy.command.id);
  await supervisor.reconcile();
  const legacyCode = codeOf(lastPrompt(ctx));
  ok(legacyCode.length === 6, '旧命令也能被接起并发码');
  approveCommand(dirB, legacy.command.id, legacyCode, { by: 'main' });
  await supervisor.reconcile();
  ok(readCommands(dirB).items.find((item) => item.id === legacy.command.id)?.state === 'running', '旧命令仍能被接起');
  const legacyOwner = JSON.parse(fs.readFileSync(path.join(tmp, '_work', 'tasks', 'legacy', 'owner.json'), 'utf8'));
  ok(legacyOwner.characterId === 'char-b', '旧命令回退命令所在目录的角色', JSON.stringify(legacyOwner));
} finally {
  console.log(`将删除临时目录：${tmp}`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-queue-owner 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-queue-owner 通过');
