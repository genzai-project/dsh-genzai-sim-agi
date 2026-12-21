/**
 * B站 工具链路径隔离：有角色时行为账本进角色包，凭证/表情包仍走账号目录。
 * 全部在临时 DSH_HOME 里跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-bili-paths-'));
process.env.DSH_HOME = temp;
process.env.USERPROFILE = temp;
fs.mkdirSync(path.join(temp, 'surfcore', 'bili'), { recursive: true });

const store = await import('../src/character-persona.js');
const paths = await import(`../plugins/dsh-genzai-sim-agi/tools/lib/state-paths.mjs?x=${Date.now()}`);

assert.equal(paths.biliStateDir(), path.join(temp, 'surfcore', 'bili'), '没有角色时回退账号目录');
assert.equal(paths.biliState('quota.json'), path.join(temp, 'surfcore', 'bili', 'quota.json'));
assert.equal(paths.accountBili('credentials.json'), path.join(temp, 'surfcore', 'bili', 'credentials.json'));

const character = store.createCharacter({ name: '角色甲', personaText: '# 卡' });
store.switchCharacter(character.character.id);
// state-paths 有 mtime 缓存；写指针后重新 import 一个新实例模拟新进程。
const paths2 = await import(`../plugins/dsh-genzai-sim-agi/tools/lib/state-paths.mjs?x=${Date.now() + 1}`);
assert.equal(paths2.biliStateDir(), path.join(temp, 'surfcore', 'characters', character.character.id, 'bili'));
assert.equal(paths2.biliState('quota.json'), path.join(temp, 'surfcore', 'characters', character.character.id, 'bili', 'quota.json'));
assert.equal(paths2.accountBili('credentials.json'), path.join(temp, 'surfcore', 'bili', 'credentials.json'), '凭证不能进角色包');

// 真跑一条工具链命令：quota status 必须读角色自己的账本，而不是旧目录。
const today = new Date().toLocaleDateString('sv-SE');
fs.writeFileSync(paths2.biliState('quota.json'), JSON.stringify({
  date: today,
  log: [{ at: new Date().toISOString(), type: 'comment', target: 'BVtest', auto: true }],
}));
const out = execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs'), 'quota', 'status'], {
  env: { ...process.env, DSH_HOME: temp, USERPROFILE: temp },
  encoding: 'utf8',
  timeout: 30_000,
});
assert.match(out, /共 1 条/, `工具没有读到角色账本：${out.slice(0, 300)}`);

// ── P59-R13-fix2：账号主人 env 覆盖（优先于 current.json） ──────────────────
const character2 = store.createCharacter({ name: '角色乙', personaText: '# 卡乙' });
const charB = character2.character.id;
process.env.GENZAI_CHARACTER_ID = charB;
const envB = paths2.currentCharacter();
assert.equal(envB?.id, charB, 'GENZAI_CHARACTER_ID 优先于 current.json');
assert.equal(envB?.name, '角色乙', 'env 覆盖时名字取 character.json');
assert.equal(paths2.biliStateDir(), path.join(temp, 'surfcore', 'characters', charB, 'bili'), 'env 覆盖：行为账本进账号主人目录');
assert.equal(paths2.accountBili('credentials.json'), path.join(temp, 'surfcore', 'bili', 'credentials.json'), 'env 覆盖也不把凭证带进角色包');
process.env.GENZAI_CHARACTER_NAME = '对外乙';
assert.equal(paths2.currentCharacter()?.name, '对外乙', 'GENZAI_CHARACTER_NAME 可选覆盖名字');
delete process.env.GENZAI_CHARACTER_NAME;
process.env.GENZAI_CHARACTER_ID = 'Bad/../x';
assert.equal(paths2.currentCharacter()?.id, character.character.id, '非法 env id → 回退 current.json');
process.env.GENZAI_CHARACTER_ID = 'char-missing';
assert.equal(paths2.currentCharacter()?.id, character.character.id, 'env id 目录不存在 → 回退 current.json');
process.env.GENZAI_CHARACTER_ID = charB;
assert.equal(paths2.currentCharacter()?.id, charB, '同进程换回合法 env → 缓存跟着换（不读旧值）');
delete process.env.GENZAI_CHARACTER_ID;
assert.equal(paths2.currentCharacter()?.id, character.character.id, '去掉 env → 回到 current.json');

// ── P59-R13-fix2：runBiliCli 注入（不覆盖其它 env）/ 非法 id 不 spawn ─────
const biliCli = await import('../src/bili-cli.js');
const baseEnv = { PATH: 'x', KEEP: '1' };
assert.equal(biliCli.biliCliEnv('', baseEnv), baseEnv, '不传 characterId → env 原样');
const injected = biliCli.biliCliEnv(charB, baseEnv);
assert.equal(injected.GENZAI_CHARACTER_ID, charB, '传 characterId → 注入 GENZAI_CHARACTER_ID');
assert.equal(injected.KEEP, '1', '注入不覆盖其它 env');
assert.equal(baseEnv.GENZAI_CHARACTER_ID, undefined, '不修改调用方 env 对象');
const bad = await biliCli.runBiliCli('help', [], { characterId: 'Bad/../x', timeoutMs: 2000 });
assert.equal(bad.ok, false);
assert.equal(bad.code, 'BILI_CLI_CHARACTER', '非法 characterId → BILI_CLI_CHARACTER（不 spawn）');

// ── P59-R13-fix2：owner lookup 60 秒缓存 / 失败回空 / 并发合并 ────────────
const { createBiliOwnerLookup } = await import('../src/bili-owner-lookup.js');
let calls = 0;
let clock = 1_000_000;
let answer = { owner: { id: charB, name: '角色乙' } };
const lookup = createBiliOwnerLookup({ request: async () => { calls += 1; return answer; }, now: () => clock, log: () => {} });
assert.equal(await lookup.get(), charB, 'lookup：取到主人 id');
assert.equal(calls, 1, 'lookup：第一次只请求一次');
assert.equal(await lookup.get(), charB, 'lookup：缓存命中');
assert.equal(calls, 1, 'lookup：60 秒内不重复请求');
clock += 60_001;
assert.equal(await lookup.get(), charB, 'lookup：过期后重查');
assert.equal(calls, 2, 'lookup：过期后第二次请求');
answer = { owner: { id: 'Bad/../x', name: '坏' } };
clock += 60_001;
assert.equal(await lookup.get(), '', 'lookup：非法 owner id 回空');
const failed = createBiliOwnerLookup({ request: async () => { throw new Error('down'); }, now: () => clock, log: () => {} });
assert.equal(await failed.get(), '', 'lookup：桥接失败回空不抛');
let pendingCalls = 0;
let resolvePending = null;
const pending = createBiliOwnerLookup({ request: () => { pendingCalls += 1; return new Promise((r) => { resolvePending = r; }); }, now: () => clock, log: () => {} });
const p1 = pending.get();
const p2 = pending.get();
await new Promise((r) => setImmediate(r));
assert.equal(pendingCalls, 1, 'lookup：并发合并成一个请求');
resolvePending({ owner: { id: character.character.id, name: '角色甲' } });
assert.equal(await p1, character.character.id, 'lookup：并发结果一致（1）');
assert.equal(await p2, character.character.id, 'lookup：并发结果一致（2）');

// ── 源码契约 ─────────────────────────────────────────────────────────────
const routeSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'bridge', 'routes', 'bili-authorize.js'), 'utf8');
assert.ok(routeSrc.includes("req.method === 'GET'") && routeSrc.includes('ownerOnly'), 'GET ownerOnly 只读摘要');
const serverSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'bridge', 'console-server.js'), 'utf8');
assert.ok(serverSrc.includes('ownerOnly') && serverSrc.includes('tokenlessAgentAllowed'), 'console-server 放行 tokenless ownerOnly');
const mcpSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'mcp-snowluma-safe.js'), 'utf8');
assert.ok(mcpSrc.includes('biliOwnerLookup.get()') && mcpSrc.includes('characterId: ownerCharacterId'), 'MCP 查主人并传给 runBiliCli');

try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
console.log('bili state paths tests OK');
