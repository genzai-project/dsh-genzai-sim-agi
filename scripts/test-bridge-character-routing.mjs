// P58-R11：令牌 → 角色路由（多角色隔离地基）。
//
// 断言四件事：
// 1. `resolveCharacterByToken` 纯逻辑：A/B 的令牌各自反解到 A/B，伪造/空令牌返回 null；
//    验证函数可注入，不需要读真实 principals。
// 2. 用 A 的 main 令牌调 home_*（home_character_card / home_command）→ 写到 A 的临时目录，B 不变；
//    当前角色是 B（模拟「B 是当前角色、A 的会话在跑」）。
// 3. 伪造令牌 → 403，A/B 都不写；空令牌（控制台式非子系统 key）→ 回落当前角色 B。
// 4. 单角色场景与今天逐字一致（只有当前角色时，令牌仍落当前目录、状态字段不变）。
//
// 所有角色目录都在 os.tmpdir() 的 genzai-* 夹具里，绝不写 data/characters/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { resolveCharacterByToken, requestCharacterId, RESOLVABLE_SUBSYSTEM_IDS } from '../src/subsystems/request-character.js';
import { readSubsystemState, patchSubsystemState } from '../src/subsystems/state.js';
import { readCommands } from '../src/subsystems/commands.js';
import { readCharacterCard, writeCharacterCard } from '../src/character-card-store.js';
import { applyCardPatch, cardStats, renderCharacterCard } from '../src/character-card.js';
import { projectCardValues, filterFieldMeta } from '../src/model-visibility.js';
import { scanCard, backupBeforeWrite } from '../src/character-home-guard.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-routing-'));
const dirA = path.join(tmpRoot, 'char-a');
const dirB = path.join(tmpRoot, 'char-b');
const fakeToken = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const stub = () => ({ ok: true });

try {
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const tokenA = issuePrincipalToken(dirA, 'main');
  const tokenB = issuePrincipalToken(dirB, 'main');
  const characters = [
    { id: 'char-a', name: '角色甲', dir: dirA },
    { id: 'char-b', name: '角色乙', dir: dirB },
  ];
  const resolveByToken = (token) => resolveCharacterByToken(token, { characters });

  // ── 1. 纯逻辑：令牌 → 角色 ──────────────────────────────────────────────
  {
    const hitA = resolveByToken(tokenA);
    ok(hitA?.id === 'char-a' && hitA?.dir === dirA && hitA?.subsystemId === 'main', 'A 的 main 令牌反解到 A');
    const hitB = resolveByToken(tokenB);
    ok(hitB?.id === 'char-b' && hitB?.dir === dirB && hitB?.subsystemId === 'main', 'B 的 main 令牌反解到 B');
    ok(resolveByToken(fakeToken) === null, '伪造令牌反解为 null');
    ok(resolveByToken('') === null && resolveByToken(null) === null, '空令牌反解为 null');
    ok(resolveByToken(tokenA.slice(0, 20)) === null, '截断令牌反解为 null');
    // 注入 verify：不读盘也能反解；且按角色/子系统逐个试。
    const calls = [];
    const injected = resolveCharacterByToken(tokenA, {
      characters,
      verify: (dir, id, token) => {
        calls.push([dir, id, token]);
        return dir === dirB && id === 'main';
      },
    });
    ok(injected?.id === 'char-b', '注入 verify 时按回调结果反解（测试可注入口）');
    ok(calls.length >= 1 && calls[0][0] === dirA, '注入 verify 按 characters 顺序逐个验证');
    ok(RESOLVABLE_SUBSYSTEM_IDS.includes('paint') && RESOLVABLE_SUBSYSTEM_IDS.includes('work'), '覆盖 main/bili/work/paint');
    ok(requestCharacterId({ id: 'char-a' }, { id: 'char-b' }) === 'char-a', 'requestCharacterId 优先反解结果');
    ok(requestCharacterId(null, { id: 'char-b' }) === 'char-b', 'requestCharacterId 回落当前角色');
  }

  // 种两份不同角色卡（本名留空，交给 home_character_card 写）。
  fs.writeFileSync(path.join(dirA, 'character-card.json'), `${JSON.stringify({ values: { ji: { identity: { realName: '' } } } })}\n`);
  fs.writeFileSync(path.join(dirB, 'character-card.json'), `${JSON.stringify({ values: { ji: { identity: { realName: '' } } } })}\n`);

  const currentB = { id: 'char-b', name: '角色乙', dir: dirB };
  const principalForDir = (key, token, characterDir) => principalForKey(key, token, {
    characterDir: characterDir || dirB,
    qqTokenOk: () => false,
  });

  // ── 2. home_character_card：A 的令牌只写 A ──────────────────────────────
  {
    const routes = createSocialV2HomeToolRoutes({
      readBody: async (req) => req.body ?? '',
      atomicWriteJson: (file, value) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
      },
      agentTokenOk: () => false,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      principalFor: principalForDir,
      resolveRequestCharacter: resolveByToken,
      characterNameOf: (id) => characters.find((item) => item.id === id)?.name || '',
      currentCharacterDir: () => dirB,
      readCurrentCharacter: () => currentB,
      characterPaths: (id) => ({ id, dir: id === 'char-a' ? dirA : dirB, innerState: path.join(id === 'char-a' ? dirA : dirB, 'inner-state.json') }),
      readCharacterCard, writeCharacterCard, applyCardPatch, cardStats, renderCharacterCard,
      projectCardValues, filterFieldMeta, scanCard, backupBeforeWrite,
      normalizeInnerState: stub, renderInnerState: stub, innerStats: stub,
      setEmotion: stub, setFeeling: stub, addPlan: stub, updatePlan: stub, removePlan: stub,
      addThought: stub, updateThought: stub, removeThought: stub, applyThoughtLimits: stub,
      thoughtsStats: stub, normalizeThoughtConfig: stub, findThought: stub,
      normalizePlanCaps: stub, findPlan: stub, countActivePlans: stub, completedBuckets: stub,
      clearCompletedPlans: stub, getPlanCaps: stub,
      addCustomEmotion: stub, addCustomFeeling: stub, innerSizeProblem: stub, scanPlans: stub, scanThoughts: stub,
      readSkillsIndex: stub, renderSkillsIndex: stub, readSkill: stub, saveSkill: stub, visibleSkillEntries: stub,
      runSkillCode: stub, getCfg: () => ({}),
      sanitizeSkillId: (value) => String(value ?? '').toLowerCase(), scanSkillText: stub,
      readShortTerm: stub, readLongTermIndex: stub, filterMemoryIndexByKey: stub, readCriticalIndex: stub,
      searchLongTerm: stub, readLongTerm: stub, readCritical: stub, canSeeScope: () => true, searchCritical: stub,
      criticalCategories: stub, appendLongMemory: stub, appendKeyMemory: stub, scanMemoryText: stub,
      readCriticalComments: stub, appendCommentMemory: stub,
    });

    const responses = [];
    const sendJson = (body, status = 200) => responses.push({ body, status });
    const last = () => responses.at(-1);
    const getUrl = (query) => ({ searchParams: new URLSearchParams(query) });
    const POST = (body, token) => ({ method: 'POST', headers: token ? { 'x-agent-token': token } : {}, body: JSON.stringify(body) });

    // A 的 main 令牌写本名。
    await routes.characterCard(POST({ key: 'subsystem:main', patch: { ji: { identity: { realName: '甲的本名' } } } }, tokenA), {}, getUrl({ key: 'subsystem:main' }), sendJson);
    ok(last().status === 200 && last().body.ok === true, 'A 令牌写角色卡成功', JSON.stringify(last().body).slice(0, 300));
    const cardA = readCharacterCard(dirA, { name: '角色甲', characterId: 'char-a' });
    const cardB = readCharacterCard(dirB, { name: '角色乙', characterId: 'char-b' });
    ok(cardA.values.ji.identity.realName === '甲的本名', '写入落在 A 的目录', JSON.stringify(cardA.values.ji.identity));
    ok(cardB.values.ji.identity.realName === '', 'B 的目录没有被写', JSON.stringify(cardB.values.ji.identity));

    // GET with A's token returns A's card identity (character.id 必须是 A，不是当前 B)。
    await routes.characterCard({ method: 'GET', headers: { 'x-agent-token': tokenA }, body: null }, {}, getUrl({ key: 'subsystem:main' }), sendJson);
    ok(last().status === 200 && last().body.character?.id === 'char-a', 'A 令牌读回 A 的身份', JSON.stringify(last().body.character));
    ok(last().body.values?.ji?.identity?.realName === '甲的本名', 'A 令牌读回 A 的字段');

    // B's token reads B.
    await routes.characterCard({ method: 'GET', headers: { 'x-agent-token': tokenB }, body: null }, {}, getUrl({ key: 'subsystem:main' }), sendJson);
    ok(last().body.character?.id === 'char-b' && last().body.values?.ji?.identity?.realName === '', 'B 令牌读回 B 的身份/字段');

    // 伪造令牌：403，且 A/B 都不变。
    const beforeA = fs.readFileSync(path.join(dirA, 'character-card.json'), 'utf8');
    const beforeB = fs.readFileSync(path.join(dirB, 'character-card.json'), 'utf8');
    await routes.characterCard(POST({ key: 'subsystem:main', patch: { ji: { identity: { realName: '伪造写入' } } } }, fakeToken), {}, getUrl({ key: 'subsystem:main' }), sendJson);
    ok(last().status === 403 && last().body.code === 'AGENT_TOKEN_INVALID', '伪造令牌被拒（AGENT_TOKEN_INVALID）');
    ok(fs.readFileSync(path.join(dirA, 'character-card.json'), 'utf8') === beforeA, '伪造令牌没有写 A');
    ok(fs.readFileSync(path.join(dirB, 'character-card.json'), 'utf8') === beforeB, '伪造令牌没有写 B');

    // 空令牌 + 非子系统 key（控制台式）→ 回落当前角色 B，行为与今天一致。
    await routes.characterCard({ method: 'GET', headers: {}, body: null }, {}, getUrl({ key: 'private:10001' }), sendJson);
    ok(last().status === 200 && last().body.character?.id === 'char-b', '空令牌回落当前角色 B', JSON.stringify(last().body.character));
  }

  // ── 3. home_subsystem / home_command：A 的令牌只落 A ─────────────────────
  {
    patchSubsystemState(dirA, 'char-a', (state) => { state.marker = 'state-A'; return state; });
    patchSubsystemState(dirB, 'char-b', (state) => { state.marker = 'state-B'; return state; });
    const cfg = { ownerQQ: '10001', subsystems: { main: { enabled: true }, work: { enabled: true }, qq: { enabled: false }, bili: { enabled: false } } };
    const routes = createSubsystemRoutes({
      readBody: async (req) => req.body ?? '',
      readCurrentCharacter: () => currentB,
      currentCharacterDir: () => dirB,
      principalFor: principalForDir,
      resolveRequestCharacter: resolveByToken,
      getCfg: () => cfg,
      stateDir: path.join(tmpRoot, 'state'),
      log: () => {},
    });
    const responses = [];
    const sendJson = (body, status = 200) => responses.push({ body, status });
    const last = () => responses.at(-1);
    const urlOf = (query = {}) => ({ searchParams: new URLSearchParams(query) });

    await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': tokenA }, body: null }, {}, urlOf({ key: 'subsystem:main' }), sendJson);
    ok(last().status === 200, 'home_subsystem status 200');
    ok(last().body.principal?.id === 'main', 'status principal=main');
    ok(last().body.state?.marker === 'state-A', 'A 令牌读到 A 的子系统状态', last().body.state?.marker);
    ok(last().body.state?.characterId === 'char-a', '状态按 A 的角色 id 读取', last().body.state?.characterId);
    ok(last().body.state?.marker !== 'state-B', '没有读到当前角色 B 的状态');

    await routes.command({
      method: 'POST', headers: { 'x-agent-token': tokenA },
      body: JSON.stringify({ key: 'subsystem:main', action: 'create', command: { target: 'work', goal: '改一个文件', risk: 'R1' } }),
    }, {}, urlOf(), sendJson);
    ok(last().status === 200 && last().body.ok === true, 'A 令牌创建命令成功', JSON.stringify(last().body).slice(0, 200));
    ok(readCommands(dirA).items.length === 1, '命令写进 A 的目录');
    ok(readCommands(dirB).items.length === 0, 'B 的目录没有命令');

    await routes.command({
      method: 'POST', headers: { 'x-agent-token': fakeToken },
      body: JSON.stringify({ key: 'subsystem:main', action: 'create', command: { target: 'work', goal: '伪造', risk: 'R1' } }),
    }, {}, urlOf(), sendJson);
    ok(last().status === 403 && last().body.code === 'AGENT_TOKEN_INVALID', '子系统路由伪造令牌被拒');
    ok(readCommands(dirA).items.length === 1 && readCommands(dirB).items.length === 0, '伪造令牌没有新增命令');

    // 单角色：当前角色 = A，只有 A；令牌仍落 A，状态字段与今天一致（status 顶层字段存在）。
    const single = createSubsystemRoutes({
      readBody: async (req) => req.body ?? '',
      readCurrentCharacter: () => ({ id: 'char-a', name: '角色甲', dir: dirA }),
      currentCharacterDir: () => dirA,
      principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || dirA, qqTokenOk: () => false }),
      resolveRequestCharacter: (token) => resolveCharacterByToken(token, { characters: [{ id: 'char-a', dir: dirA }] }),
      getCfg: () => cfg,
      stateDir: path.join(tmpRoot, 'state'),
      log: () => {},
    });
    const singleResponses = [];
    const singleJson = (body, status = 200) => singleResponses.push({ body, status });
    await single.subsystem({ method: 'GET', headers: { 'x-agent-token': tokenA }, body: null }, {}, urlOf({ key: 'subsystem:main' }), singleJson);
    const singleBody = singleResponses.at(-1).body;
    ok(singleResponses.at(-1).status === 200 && singleBody.state?.marker === 'state-A', '单角色：令牌仍落当前角色目录');
    // 单角色时 home_subsystem status 的形状与改动前完全一致（字段集合是硬断言）。
    // P63-R5：新增 intent 只读摘要（默认关时 enabled=false、不读文件）。
    const statusFields = ['ok', 'now', 'nowBlock', 'principal', 'switches', 'desired', 'state', 'heartbeat', 'mailbox', 'intent', 'commands', 'commandCounts', 'requests'];
    for (const field of statusFields) {
      ok(Object.prototype.hasOwnProperty.call(singleBody, field), `单角色 status 字段未变：${field}`);
    }
    ok(Object.keys(singleBody).sort().join(',') === statusFields.slice().sort().join(','), '单角色 status 字段集合逐字一致', Object.keys(singleBody).join(','));
    ok(singleBody.principal?.id === 'main' && singleBody.principal?.kind === 'subsystem', '单角色 principal 形状未变');
    ok(singleBody.switches?.main === true, '单角色 switches 形状未变');
    ok(singleBody.state?.characterId === 'char-a', '单角色 state 仍按当前角色读取');
    ok(Array.isArray(singleBody.commands) && singleBody.commandCounts?.total === 1, '单角色命令字段未变');
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bridge-character-routing 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bridge-character-routing 通过');
