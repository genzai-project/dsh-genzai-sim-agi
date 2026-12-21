// P59-R14：工作分账核对（只核对，不重建）。
//
// 两道命令、两个 characterId：
// 1. 命令表按角色目录分开（A 的命令不出现在 B 的表里，反之亦然）；
// 2. 结果按单落回各自命令表（A done 不影响 B）；
// 3. 命令 id 是每角色目录自增（可能重号）——按「目录 + id」定位，不串单；
// 4. 工作区 `_work` 是共享的，但任务目录 `_work/tasks/<代号>` 里写 owner.json（归属）；
// 5. 路由层用各自令牌写入各自目录；伪造令牌 403；B 的令牌不能改 A 的表。
//
// 全部在 os.tmpdir() 的 genzai-* 夹具里；不起会话、不跑工作进程、不发 QQ。
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCommand, readCommands, updateCommand } from '../src/subsystems/commands.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { resolveCharacterByToken } from '../src/subsystems/request-character.js';

let pass = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-work-owner-'));
if (!tmpRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase())) throw new Error('临时目录越界');
const dirA = path.join(tmpRoot, 'char-a');
const dirB = path.join(tmpRoot, 'char-b');
const workspace = path.join(tmpRoot, '_work');
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });
fs.mkdirSync(path.join(workspace, 'tasks'), { recursive: true });
const sharedTasks = path.join(workspace, 'tasks');

try {
  const tokenA = issuePrincipalToken(dirA, 'main');
  const tokenB = issuePrincipalToken(dirB, 'main');
  const characters = [
    { id: 'char-a', name: '角色甲', dir: dirA },
    { id: 'char-b', name: '角色乙', dir: dirB },
  ];

  // ── 1. 纯命令表：两个 characterId ──────────────────────────────────────
  const madeA = createCommand(dirA, { target: 'work', goal: 'A 的单：改 a.txt', risk: 'R1', taskCode: 'T-A' }, { by: 'main', characterId: 'char-a' });
  const madeB = createCommand(dirB, { target: 'work', goal: 'B 的单：改 b.txt', risk: 'R1', taskCode: 'T-B' }, { by: 'main', characterId: 'char-b' });
  ok(madeA.ok === true && madeB.ok === true, '两个角色各建一张工作单');
  ok(madeA.command.characterId === 'char-a' && madeB.command.characterId === 'char-b', '命令记录带各自 characterId');
  ok(madeA.command.goal.includes('a.txt') && madeB.command.goal.includes('b.txt'), '目标不串');
  ok(fs.existsSync(path.join(dirA, 'subsystems', 'commands.json')), 'A 的命令表在 A 目录');
  ok(fs.existsSync(path.join(dirB, 'subsystems', 'commands.json')), 'B 的命令表在 B 目录');
  const tableA = JSON.parse(fs.readFileSync(path.join(dirA, 'subsystems', 'commands.json'), 'utf8'));
  const tableB = JSON.parse(fs.readFileSync(path.join(dirB, 'subsystems', 'commands.json'), 'utf8'));
  ok(tableA.items.length === 1 && tableA.items[0].characterId === 'char-a', 'A 磁盘表只有 A 的单');
  ok(tableB.items.length === 1 && tableB.items[0].characterId === 'char-b', 'B 磁盘表只有 B 的单');
  ok(tableA.items[0].id === tableB.items[0].id, '两张单 id 相同（每角色目录自增，跨角色会重号）');
  ok(readCommands(dirA).items[0].goal === 'A 的单：改 a.txt', 'readCommands(A) 读到 A 的单');
  ok(readCommands(dirB).items[0].goal === 'B 的单：改 b.txt', 'readCommands(B) 读到 B 的单');

  // ── 2. 结果回各自命令表（同 id 不串） ──────────────────────────────────
  const reviewA = updateCommand(dirA, madeA.command.id, { state: 'reviewed' }, { by: 'main', note: 'A 审' });
  ok(reviewA.ok === true && reviewA.command.state === 'reviewed', 'A 的单 draft → reviewed');
  updateCommand(dirA, madeA.command.id, { state: 'planned' }, { by: 'work', note: 'A 计划' });
  updateCommand(dirA, madeA.command.id, { state: 'main_approved' }, { by: 'main', note: 'A 批' });
  const runA = updateCommand(dirA, madeA.command.id, { state: 'running' }, { by: 'system', note: 'A 开工' });
  ok(runA.ok === true && runA.command.state === 'running', 'A 的单转 running');
  ok(readCommands(dirB).items[0].state === 'draft', 'B 的单仍是 draft（没被 A 的状态带走）');
  const doneA = updateCommand(dirA, madeA.command.id, { state: 'done', result: { summary: 'A 改完了', artifacts: ['_work/tasks/T-A/a.txt'] } }, { by: 'work', note: 'A 完成' });
  ok(doneA.ok === true && doneA.command.state === 'done', 'A 的单 done');
  ok(doneA.command.result?.summary === 'A 改完了', 'A 的结果落回 A 的单');
  const bAfter = readCommands(dirB).items[0];
  ok(bAfter.state === 'draft' && !bAfter.result, 'B 的单没有 A 的结果');
  const aAfter = readCommands(dirA).items[0];
  ok(aAfter.state === 'done' && aAfter.result?.summary === 'A 改完了', 'A 的单结果仍在 A 表');
  // 用 B 的目录 + 相同 id 去写：只能写 B 自己那条，绝不能改到 A（这是同 id 防串的核心）。
  const writeBSameId = updateCommand(dirB, madeA.command.id, { state: 'reviewed' }, { by: 'main', note: 'B 用同 id 审' });
  ok(writeBSameId.ok === true && writeBSameId.command.characterId === 'char-b', 'B 目录用同 id 改的是 B 自己那条');
  ok(readCommands(dirA).items[0].result?.summary === 'A 改完了', 'A 的单没被 B 同 id 写入覆盖');
  ok(readCommands(dirB).items[0].state === 'reviewed', 'B 的单按自己的状态推进');

  // ── 3. 路由：各自令牌写各自命令表 ─────────────────────────────────────
  const cfg = {
    ownerQQ: '10001',
    subsystems: { main: { enabled: true }, work: { enabled: true }, qq: { enabled: false }, bili: { enabled: false } },
    work: { allowedRoots: [workspace] },
  };
  const route = createSubsystemRoutes({
    readBody: async (req) => req.body ?? '',
    readCurrentCharacter: () => characters[1],
    currentCharacterDir: () => dirB,
    principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || dirB, qqTokenOk: () => false }),
    resolveRequestCharacter: (token) => resolveCharacterByToken(token, { characters }),
    getCfg: () => cfg,
    stateDir: path.join(tmpRoot, 'state'),
    log: () => {},
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses.at(-1);
  const post = (token, body) => ({ method: 'POST', headers: token ? { 'x-agent-token': token } : {}, body: JSON.stringify(body) });
  const urlOf = (query = {}) => ({ searchParams: new URLSearchParams(query) });

  await route.command(post(tokenA, {
    key: 'subsystem:main', action: 'create',
    command: { target: 'work', goal: 'A 路由单', risk: 'R1', taskCode: 'T-RA' },
  }), {}, urlOf(), sendJson);
  ok(last().status === 200 && last().body.ok === true, 'A 令牌经路由建工作单成功', JSON.stringify(last().body).slice(0, 200));
  ok(readCommands(dirA).items.length === 2 && readCommands(dirB).items.length === 1, 'A 的命令只进 A 表（B 表不多一条）');
  const aRouteCommand = readCommands(dirA).items.find((item) => item.goal === 'A 路由单');
  ok(aRouteCommand?.characterId === 'char-a', '路由建的 A 单带 characterId A');

  await route.command(post(tokenA, {
    key: 'subsystem:main', action: 'create',
    command: { target: 'work', goal: 'A 同名代号单', risk: 'R1', taskCode: 'T-B' },
  }), {}, urlOf(), sendJson);
  ok(last().status === 200 && last().body.ok === true, 'A 可以用和 B 相同的 taskCode（命令表按角色分，查重只看自己表）');

  await route.command(post(tokenB, { key: 'subsystem:main', action: 'list', target: 'work' }), {}, urlOf(), sendJson);
  ok(last().status === 200 && last().body.commands.length === 1, 'B 令牌 list 只看到 B 自己的 1 条');
  ok(last().body.commands[0].goal === 'B 的单：改 b.txt', 'B 的 list 没有 A 的单');

  await route.command(post(tokenA, { key: 'subsystem:main', action: 'update', id: bAfter.id, command: { state: 'done', result: { summary: 'A 想写的' } } }), {}, urlOf(), sendJson);
  const bStill = readCommands(dirB).items.find((item) => item.id === bAfter.id);
  ok(bStill.result?.summary !== 'A 想写的', 'A 令牌拿 B 的单 id 也改不到 B（按 A 目录定位）');

  await route.command(post('deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', {
    key: 'subsystem:main', action: 'create', command: { target: 'work', goal: '伪造', risk: 'R1' },
  }), {}, urlOf(), sendJson);
  ok(last().status === 403, '伪造令牌 403');
  ok(readCommands(dirA).items.length === 3 && readCommands(dirB).items.length === 1, '伪造令牌没有新增命令');

  // ── 4. 共享工作区 + owner.json 契约 ────────────────────────────────────
  // 任务目录是共享根下的 `<代号>`；归属写在目录里的 owner.json（源码契约 + 文件读写）。
  const taskA = path.join(sharedTasks, 'T-A');
  const taskB = path.join(sharedTasks, 'T-B');
  fs.mkdirSync(taskA, { recursive: true });
  fs.mkdirSync(taskB, { recursive: true });
  fs.writeFileSync(path.join(taskA, 'owner.json'), `${JSON.stringify({ characterId: 'char-a', characterName: '角色甲', createdAt: '2026-01-01T00:00:00.000Z' })}\n`);
  fs.writeFileSync(path.join(taskB, 'owner.json'), `${JSON.stringify({ characterId: 'char-b', characterName: '角色乙', createdAt: '2026-01-01T00:00:00.000Z' })}\n`);
  ok(JSON.parse(fs.readFileSync(path.join(taskA, 'owner.json'), 'utf8')).characterId === 'char-a', '共享任务目录里 A 的 owner.json 是 A');
  ok(JSON.parse(fs.readFileSync(path.join(taskB, 'owner.json'), 'utf8')).characterId === 'char-b', '共享任务目录里 B 的 owner.json 是 B');
  ok(path.dirname(taskA) === sharedTasks && path.dirname(taskB) === sharedTasks, '任务目录都在同一个共享工作区下');
  ok(path.basename(taskA) === 'T-A' && path.basename(taskB) === 'T-B', '任务目录按代号分，不互相覆盖');
  const supervisorSrc = readSupervisorSource(new URL('../plugins/dsh-genzai-sim-agi/lib/subsystems/', import.meta.url));
  ok(supervisorSrc.includes("path.join(taskDir, 'owner.json')"), 'startWork 写 owner.json');
  ok(supervisorSrc.includes('characterId: String(character.id') && supervisorSrc.includes('characterName: String(character.name'), 'owner.json 写 characterId/characterName');
  ok(supervisorSrc.includes('workRootFor(cfg)') && supervisorSrc.includes("path.join(workRootFor(cfg), 'tasks'"), '任务目录来自同一个共享 workRoot');
  ok(supervisorSrc.includes('workSessionId(characterId, command)'), '工作会话 id 带角色 id（B 不会复用 A 的会话）');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-owner-isolation 失败 ${failures} 项（通过 ${pass}）`);
  process.exit(1);
}
console.log(`\n✅ test-work-owner-isolation 通过（${pass} 项）`);
