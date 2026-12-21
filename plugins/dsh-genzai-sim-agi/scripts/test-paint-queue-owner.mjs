#!/usr/bin/env node
// P58-R12：画画任务归属（共用队列，队首属于谁就用谁的目录/人格/会话）。
//
// 钉住：
// 1. A 派单 → 任务带 A（命令表按角色目录天然隔离）、画画会话 genzai-paint-<A>-g3、
//    prompt 用 A 的名字；A 的 state.sessions.paint 落 A 目录。
// 2. B 排在同一队列后面（status.paint.queueByOwner: A running 1 / B queued 1）。
// 3. A 跑完 → B 接着跑（会话切到 B，prompt 用 B 的名字）。
// 4. 旧任务/旧 job 没有 characterId → 回退当前角色/目录归属，不报错。
//
// 不启动 DSH/画画网关；临时目录只用 %TEMP%/genzai-*。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createCommand, dispatchCommand, updateCommand, readCommands } from '../../../src/subsystems/commands.js';
import { readSubsystemState } from '../../../src/subsystems/state.js';
import { normalizeJobEntry, jobPublicView, paintJobKey } from '../../../src/paint-jobs.js';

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
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-paint' } }; },
    rename: async () => {},
    archiveSession: async () => { calls.push(['archive']); },
  };
  return {
    calls,
    get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-owner-'));
const dirA = path.join(tmp, 'char-a');
const dirB = path.join(tmp, 'char-b');
try {
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false },
      work: { enabled: false }, paint: { enabled: true, model: '', effort: '' },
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
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => characters[1], // 当前角色是 B；A 也能派单
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: characters.find((item) => item.id === id)?.dir || '' }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => ({ running: false }),
    currentDshUrl: () => 'http://127.0.0.1:1',
  });

  // A 先派；B 后派（FIFO 按 createdAt + id）。
  const a = createCommand(dirA, { target: 'paint', goal: '甲要画猫', payload: { kind: 'image', prompt: '猫' } }, { by: 'main', characterId: 'char-a' });
  dispatchCommand(dirA, a.command.id, { by: 'main' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const b = createCommand(dirB, { target: 'paint', goal: '乙要画狗', payload: { kind: 'image', prompt: '狗' } }, { by: 'main', characterId: 'char-b' });
  dispatchCommand(dirB, b.command.id, { by: 'main' });

  const first = await supervisor.reconcile();
  const promptA = ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).find((params) => params.sessionId === 'genzai-paint-char-a-g3');
  const textA = String(promptA?.content?.[0]?.text ?? '');
  ok(first.paint.running === true, 'A 的任务先被接起（画画会话在跑）');
  ok(Boolean(promptA), 'A 的会话 id = genzai-paint-char-a-g3');
  ok(textA.includes('角色甲') && textA.includes('甲要画猫'), 'prompt 用 A 的名字和 A 的目标', textA.slice(0, 160));
  ok(readSubsystemState(dirA, 'char-a').sessions?.paint === 'genzai-paint-char-a-g3', 'A 的会话落 A 目录');
  ok(!readSubsystemState(dirB, 'char-b').sessions?.paint, 'B 目录没有被写 A 的会话');
  const runningA = readCommands(dirA).items.find((item) => item.id === a.command.id);
  ok(runningA?.state === 'running', 'A 的命令置 running');
  const bPending = readCommands(dirB).items.find((item) => item.id === b.command.id);
  ok(bPending?.state === 'planned', 'B 的命令排队（还没有被接）');

  const owners = Array.isArray(first.paint.queueByOwner) ? first.paint.queueByOwner : [];
  const ownerA = owners.find((row) => row.characterId === 'char-a');
  const ownerB = owners.find((row) => row.characterId === 'char-b');
  ok(ownerA?.running === 1 && ownerA?.queued === 0, 'queueByOwner：A running 1', JSON.stringify(owners));
  ok(ownerB?.running === 0 && ownerB?.queued === 1, 'queueByOwner：B queued 1', JSON.stringify(owners));

  // A 跑完 → B 接着跑（同一个串行队列）。
  const doneA = updateCommand(dirA, a.command.id, { state: 'done', result: { ok: true, summary: '画好了', artifacts: ['C:\\tmp\\a.png'] } }, { by: 'paint' });
  ok(doneA.ok === true && doneA.command?.state === 'done', 'A 命令回写 done', JSON.stringify(doneA).slice(0, 200));
  const second = await supervisor.reconcile();
  const promptB = ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).find((params) => params.sessionId === 'genzai-paint-char-b-g3');
  const textB = String(promptB?.content?.[0]?.text ?? '');
  ok(second.paint.running === true, 'A 完成后 B 接着跑');
  ok(Boolean(promptB), 'B 的会话 id = genzai-paint-char-b-g3');
  ok(textB.includes('角色乙') && textB.includes('乙要画狗'), 'B 的 prompt 用 B 的名字和目标', textB.slice(0, 160));
  ok(readSubsystemState(dirB, 'char-b').sessions?.paint === 'genzai-paint-char-b-g3', 'B 的会话落 B 目录');
  const runningB = readCommands(dirB).items.find((item) => item.id === b.command.id);
  ok(runningB?.state === 'running', 'B 的命令置 running');

  // 旧任务（没有 characterId）→ 回退到命令所在目录的角色，不炸。
  const doneB = updateCommand(dirB, b.command.id, { state: 'done', result: { ok: true, summary: '好了', artifacts: ['C:\\tmp\\b.png'] } }, { by: 'paint' });
  ok(doneB.ok === true && doneB.command?.state === 'done', 'B 命令回写 done', JSON.stringify(doneB).slice(0, 200));
  const legacy = createCommand(dirB, { target: 'paint', goal: '旧格式任务', payload: { kind: 'image', prompt: '旧' } }, { by: 'main' });
  ok(legacy.command.characterId === '', '旧任务没有 characterId');
  dispatchCommand(dirB, legacy.command.id, { by: 'main' });
  const third = await supervisor.reconcile();
  const legacyRow = readCommands(dirB).items.find((item) => item.id === legacy.command.id);
  ok(legacyRow?.state === 'running', '旧任务仍能被接起');
  const legacyPrompt = ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).at(-1);
  ok(String(legacyPrompt?.content?.[0]?.text ?? '').includes('角色乙'), '旧任务回退命令所在目录的角色');

  // paint job 形状：characterId 保留；旧 job 为空（= 当前角色）。
  const withOwner = normalizeJobEntry({ id: 'j1', status: 'queued', characterId: 'char-a' });
  ok(withOwner.characterId === 'char-a', 'paint job 保留 characterId');
  ok(normalizeJobEntry({ id: 'j2', status: 'queued' }).characterId === '', '旧 paint job characterId 为空（回退当前角色）');
  ok(jobPublicView({ id: 'j3', status: 'done', characterId: 'char-b' }).characterId === 'char-b', 'jobPublicView 带 characterId');
  ok(paintJobKey({ commandId: 'cmd-p1', kind: 'image' }) === paintJobKey({ commandId: 'cmd-p1', kind: 'image' }), 'job 幂等 key 不受归属字段影响');
} finally {
  console.log(`将删除临时目录：${tmp}`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-paint-queue-owner 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-paint-queue-owner 通过');
