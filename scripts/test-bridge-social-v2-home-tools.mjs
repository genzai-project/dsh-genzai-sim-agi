#!/usr/bin/env node
/** 第二十九刀：home_* 四个工具端点已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  normalizePlanCaps, findPlan, countActivePlans, completedBuckets, clearCompletedPlans,
  addThought, updateThought, removeThought, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig,
} from '../src/inner-state.js';
import { appendShortTerm, readShortTerm as readShortTermReal } from '../src/memory-v2.js';
import { normalizeConsolidationDraft, writeConsolidationDraft } from '../src/memory-consolidation.js';
import { scanThoughts } from '../src/character-home-guard.js';
import * as capabilitiesMod from '../src/subsystems/capabilities.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'route-assembly.js'), 'utf8');
for (const endpoint of ['character-card', 'inner-state', 'skills', 'memory-deep']) {
  assert.ok(!bridge.includes(`url.pathname === '/api/socialV2/${endpoint}'`), `bridge.js 仍内联 ${endpoint}`);
  assert.ok(bridge.includes(`path: '/api/socialV2/${endpoint}'`), `bridge.js 路由表缺少 ${endpoint}`);
}
assert.ok(bridge.includes('createSocialV2HomeToolRoutes'), 'bridge.js 未装配 createSocialV2HomeToolRoutes');
// P46-R3：控制台发言只回执；路由必须登记。
assert.ok(bridge.includes("path: '/api/socialV2/console-say'"), '路由表缺少 console-say');

function make(stateOverrides = {}) {
  const calls = [];
  const responses = [];
  const state = {
    tokenOk: true,
    sessionOk: true,
    toolFlags: { characterCard: true, innerState: true, skills: true, deepMemory: true },
    chDir: '/char-1',
    current: { id: 'char-1', name: '小测' },
    card: { values: {}, fieldMeta: {}, legacy: {} },
    scanCardResult: null,
    patchResult: { card: { changed: true }, changed: ['ji.identity.realName'], skipped: [], forbidden: [], unknown: [] },
    backupError: null,
    innerSizeProblem: null,
    scanPlansResult: null,
    innerStateRaw: {
      plans: {
        short: [{ id: 'p1', text: '已有', status: 'open', importance: 2 }, { id: 'p2', text: '待删', status: 'open', importance: 1 }],
        medium: [], long: [],
      },
      emotions: { base: {}, custom: [] }, feelings: { base: {}, custom: [] },
    },
    skillsIndex: {
      entries: [
        { id: 'g', scope: 'global', title: '公共', summary: 's', tags: [], updatedAt: '2' },
        { id: 'q', scope: 'qq-group', title: '群', summary: 's', tags: [], updatedAt: '1' },
        { id: 'p', scope: 'qq-private', title: '私', summary: 's', tags: [], updatedAt: '3' },
      ],
    },
    skillEntry: { id: 'q', title: '群' },
    skillProblem: null,
    criticalEntry: { id: 'k1', scope: 'group:1' },
    scopeVisible: true,
    longEntry: { id: 'l1' },
    keyEntry: { id: 'k1' },
    comment: { id: 'cm1', text: '这句记下了', author: '小测', authorType: 'model' },
    comments: [{ id: 'cm0', text: '旧评论', author: '主人', authorType: 'owner' }],
    memoryProblem: null,
    ...stateOverrides,
  };
  const routes = createSocialV2HomeToolRoutes({
    readBody: async (req) => req.body,
    atomicWriteJson: (file, obj) => calls.push(['atomicWriteJson', file, obj]),
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionOk,
    v2ToolEnabled: (flag) => state.toolFlags[flag] !== false,
    principalFor: state.principalFor,
    requireCapability: state.requireCapability,
    addInnerRequest: state.addInnerRequest,
    currentCharacterDir: () => state.chDir,
    readCurrentCharacter: () => state.current,
    characterPaths: state.characterPaths ?? (() => ({ innerState: '/char-1/inner-state.json' })),
    readCharacterCard: () => state.card,
    writeCharacterCard: (chDir, card, opts) => calls.push(['writeCharacterCard', chDir, card, opts]),
    applyCardPatch: (card, patch, opts) => { calls.push(['applyCardPatch', patch, opts]); return state.patchResult; },
    cardStats: () => ({ filled: 1 }),
    renderCharacterCard: (card, opts) => { calls.push(['renderCharacterCard', opts]); return 'CARD'; },
    projectCardValues: (card, audience) => { calls.push(['projectCardValues', audience]); return { name: 'n' }; },
    filterFieldMeta: (card, audience) => { calls.push(['filterFieldMeta', audience]); return { name: { source: 'owner' } }; },
    scanCard: (card) => { calls.push(['scanCard', card]); return state.scanCardResult; },
    backupBeforeWrite: (file, opts) => {
      calls.push(['backupBeforeWrite', file, opts]);
      if (state.backupError) throw state.backupError;
      return 'backup';
    },
    normalizeInnerState: (raw) => raw || state.innerStateRaw || { plans: { short: [], medium: [], long: [] } },
    renderInnerState: (st, opts) => { calls.push(['renderInnerState', opts]); return 'INNER'; },
    innerStats: () => ({ plans: 0 }),
    setEmotion: (st, id, patch) => { calls.push(['setEmotion', id, patch]); return st; },
    setFeeling: (st, id, value) => { calls.push(['setFeeling', id, value]); return st; },
    addPlan: (st, plan) => { calls.push(['addPlan', plan]); return st; },
    updatePlan: (st, id, patch) => { calls.push(['updatePlan', id, patch]); return st; },
    removePlan: (st, id) => { calls.push(['removePlan', id]); return st; },
    addThought, updateThought, removeThought, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig,
    findThought: (st, id) => {
      const list = [...(st?.thoughts?.pinned ?? []), ...(st?.thoughts?.stream ?? [])];
      const hit = list.find((item) => item.id === id);
      return hit ? { where: 'stream', thought: hit } : null;
    },
    getThoughtCaps: () => state.thoughtCaps ?? { pinSlots: 3, maxTokens: 2000 },
    normalizePlanCaps,
    findPlan,
    countActivePlans,
    completedBuckets,
    clearCompletedPlans,
    getPlanCaps: () => state.planCaps ?? { short: 100, medium: 80, long: 60 },
    addCustomEmotion: (st, payload) => { calls.push(['addCustomEmotion', payload]); return st; },
    addCustomFeeling: (st, payload) => { calls.push(['addCustomFeeling', payload]); return st; },
    innerSizeProblem: () => state.innerSizeProblem,
    scanPlans: (st) => { calls.push(['scanPlans', st]); return state.scanPlansResult; },
    scanThoughts: (st) => { calls.push(['scanThoughts', st]); return state.scanThoughtsResult ?? null; },
    runSkillCode: async ({ code, input }) => { calls.push(['runSkillCode', code, input]); return { ok: true, output: '{"ok":true}', logs: '' }; },
    getCfg: () => ({ ownerQQ: state.ownerQQ || '', characterHome: { skills: { programsEnabled: true } } }),
    sendPrivate: async (key, text) => { calls.push(['sendPrivate', key, text]); return { ok: true }; },
    readSkillsIndex: () => state.skillsIndex,
    renderSkillsIndex: (dir, opts) => { calls.push(['renderSkillsIndex', opts]); return 'SKILLS'; },
    readSkill: (dir, id, opts) => { calls.push(['readSkill', id, opts]); return state.skillEntry; },
    saveSkill: (dir, payload) => { calls.push(['saveSkill', dir, payload]); return { entry: { id: 'q' } }; },
    visibleSkillEntries: (entries, scope) => {
      calls.push(['visibleSkillEntries', scope]);
      return entries.filter((entry) => entry.scope === 'global' || entry.scope === scope);
    },
    sanitizeSkillId: (value) => String(value).trim().toLowerCase().replace(/\s+/g, '-'),
    scanSkillText: (payload) => { calls.push(['scanSkillText', payload]); return state.skillProblem; },
    readShortTerm: state.readShortTerm ?? ((dir, opts) => { calls.push(['readShortTerm', opts]); return [{ id: 'm1' }]; }),
    readLongTermIndex: () => ({ entries: [{ id: 'l1' }] }),
    filterMemoryIndexByKey: (entries, key) => { calls.push(['filterMemoryIndexByKey', key]); return entries; },
    readCriticalIndex: () => ({ entries: [{ id: 'k1' }] }),
    searchLongTerm: async (dir, opts) => { calls.push(['searchLongTerm', opts]); return [{ id: 'l2' }]; },
    readLongTerm: (dir, opts) => { calls.push(['readLongTerm', opts]); return [{ id: 'l3' }]; },
    readCritical: (dir, id) => { calls.push(['readCritical', id]); return state.criticalEntry; },
    canSeeScope: (scope, key) => { calls.push(['canSeeScope', scope, key]); return state.scopeVisible; },
    searchCritical: (dir, opts) => { calls.push(['searchCritical', opts]); return [{ id: 'k2' }]; },
    criticalCategories: () => ['person'],
    appendLongMemory: (dir, payload) => { calls.push(['appendLongTerm', dir, payload]); return { ok: true, entry: state.longEntry }; },
    appendKeyMemory: (dir, payload) => { calls.push(['appendCritical', dir, payload]); return { ok: true, entry: state.keyEntry }; },
    scanMemoryText: (text) => { calls.push(['scanMemoryText', text]); return state.memoryProblem; },
    readCriticalComments: (dir, id) => { calls.push(['readCriticalComments', dir, id]); return id ? state.comments : { k1: state.comments }; },
    appendCommentMemory: (dir, payload) => { calls.push(['appendCriticalComment', dir, payload]); return { ok: true, comment: state.comment }; },
    // P59-R16：群发言同步闸门（默认不接 = 群发言 fail-closed）。
    groupSpeechGate: state.groupSpeechGate,
  });
  const sendJson = (body, status = 200) => { responses.push({ body, status }); };
  const last = () => responses[responses.length - 1];
  return { state, calls, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });
const agent = { 'x-agent-token': 't' };

// 缺依赖
assert.throws(() => createSocialV2HomeToolRoutes({}), /缺少依赖/);

// 门禁与 no-character
{
  const { routes, sendJson, last } = make();
  await routes.characterCard(req('GET'), {}, url(), sendJson);
  assert.equal(last().status, 400);
  const denied = make({ tokenOk: false });
  await denied.routes.characterCard(req('GET', {}, agent), {}, url('key=group:1'), denied.sendJson);
  assert.equal(denied.last().status, 403, 'token 无效必须 403');
  const notAllowed = make({ sessionOk: false });
  await notAllowed.routes.characterCard(req('GET', {}, agent), {}, url('key=group:1'), notAllowed.sendJson);
  assert.equal(notAllowed.last().status, 403, '会话不在白名单必须 403');
  const noChar = make({ chDir: '' });
  await noChar.routes.characterCard(req('GET', {}, agent), {}, url('key=group:1'), noChar.sendJson);
  assert.equal(noChar.last().status, 409);
  assert.equal(noChar.last().body.code, 'CARD_NO_CHARACTER');
}

// character-card：GET 按 audience 投影；POST 对象 body 真正进入 patch
{
  const { state, calls, routes, sendJson, last } = make();
  await routes.characterCard(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.render, 'CARD');
  assert.deepEqual(calls.filter((c) => c[0] === 'projectCardValues')[0], ['projectCardValues', 'qq-group']);
  assert.deepEqual(calls.filter((c) => c[0] === 'filterFieldMeta')[0], ['filterFieldMeta', 'qq-group']);
  assert.deepEqual(calls.filter((c) => c[0] === 'renderCharacterCard')[0], ['renderCharacterCard', { audience: 'qq-group' }]);

  calls.length = 0;
  await routes.characterCard(req('POST', { key: 'group:1', patch: { ji: { identity: { realName: '鲸' } } } }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  const patchCall = calls.find((c) => c[0] === 'applyCardPatch');
  assert.ok(patchCall, '对象 body 必须进入 applyCardPatch');
  assert.deepEqual(patchCall[2], { source: 'model', onlyEmpty: true, force: false, audience: 'qq-group' });
  assert.ok(calls.some((c) => c[0] === 'backupBeforeWrite'));
  assert.ok(calls.some((c) => c[0] === 'writeCharacterCard'));

  // 字符串 body 兼容
  calls.length = 0;
  state.patchResult = { card: {}, changed: [], skipped: [], forbidden: [], unknown: [] };
  await routes.characterCard(req('POST', JSON.stringify({ key: 'private:1', values: { a: 1 } }), agent), {}, url(), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.changed.length, 0);
  assert.deepEqual(calls.find((c) => c[0] === 'applyCardPatch')[2].audience, 'qq-private');
}

// character-card：force / forbidden / unknown / privacy
{
  const force = make();
  await force.routes.characterCard(req('POST', { key: 'group:1', force: true, patch: {} }, agent), {}, url(), force.sendJson);
  assert.equal(force.last().status, 403);
  assert.equal(force.last().body.code, 'CARD_FORCE_FORBIDDEN');

  const forbidden = make({ patchResult: { card: {}, changed: [], skipped: [], forbidden: [{ label: '私密' }], unknown: [] } });
  await forbidden.routes.characterCard(req('POST', { key: 'group:1', patch: {} }, agent), {}, url(), forbidden.sendJson);
  assert.equal(forbidden.last().status, 403);
  assert.equal(forbidden.last().body.code, 'CARD_FIELD_VISIBILITY');

  const unknown = make({ patchResult: { card: {}, changed: [], skipped: [], forbidden: [], unknown: ['x'] } });
  await unknown.routes.characterCard(req('POST', { key: 'group:1', patch: {} }, agent), {}, url(), unknown.sendJson);
  assert.equal(unknown.last().status, 400);
  assert.equal(unknown.last().body.code, 'CARD_UNKNOWN_FIELD');

  const privacy = make({ scanCardResult: { code: 'CARD_PRIVACY', error: '含密钥' } });
  await privacy.routes.characterCard(req('POST', { key: 'group:1', patch: {} }, agent), {}, url(), privacy.sendJson);
  assert.equal(privacy.last().status, 400);
  assert.equal(privacy.last().body.code, 'CARD_PRIVACY');

  const disabled = make({ toolFlags: { characterCard: false } });
  await disabled.routes.characterCard(req('GET'), {}, url('key=group:1'), disabled.sendJson);
  assert.equal(disabled.last().status, 403);
  assert.equal(disabled.last().body.code, 'CARD_DISABLED');
}

// inner-state：GET、update 剥离主人锁定、备份与写入
{
  const { calls, routes, sendJson, last } = make();
  await routes.innerState(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.view, 'compact', 'P39：read 默认 compact');
  assert.equal(last().body.render, undefined, 'P39：compact 默认不带 render');

  // P22-R3：compact 默认形状 + 同版本 10 分钟短路；full 仍带 completed。
  await routes.innerState(req('GET'), {}, url('key=group:1&view=compact'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.view, 'compact');
  assert.equal(last().body.completed, undefined, 'compact 不带 completed 全文');
  assert.deepEqual(last().body.state?.plans, {}, 'P26：QQ 群 compact 不带规划');
  assert.deepEqual(last().body.state?.thoughts, { pinned: [], stream: [], streamTotal: 0 }, 'P26：QQ 群 compact 不带心念');
  // QQ 主人私聊仍给全量规划。
  const ownerPrivate = make({ ownerQQ: '1' });
  await ownerPrivate.routes.innerState(req('GET', {}, agent), {}, url('key=private:1&view=compact'), ownerPrivate.sendJson);
  assert.ok(Array.isArray(ownerPrivate.last().body.state?.plans?.short), 'QQ 主人私聊 compact 带 plans: ' + JSON.stringify(ownerPrivate.last().body).slice(0, 500));
  // 这里没有真实 inner-state 文件，read() 每次会 normalize(null) 生成新的 updatedAt，
  // 所以不在路由层断言 unchanged；同版本短路由 test-p22-inner-compact 的纯函数覆盖。
  await routes.innerState(req('GET'), {}, url('key=group:1&view=full'), sendJson);
  assert.equal(last().body.view, undefined, 'full 不标 view');
  assert.ok(last().body.completed, 'full 仍带 completed');

  calls.length = 0;
  await routes.innerState(req('POST', {
    key: 'group:1',
    plan: undefined,
    plans: [
      { id: 'p1', importance: 2, importanceLocked: true, force: true, text: 'x' },
      { text: '新计划', layer: 'short' },
    ],
    removePlan: 'p2',
    addEmotion: { label: '开心', value: 1 },
    addFeeling: { label: '亲近', value: 1 },
  }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  assert.equal(last().body.view, 'receipt', 'P39：内心写默认只回执');
  assert.ok(JSON.stringify(last().body).length <= 800, `P39：内心写回执 ≤800（实际 ${JSON.stringify(last().body).length}）`);
  const update = calls.find((c) => c[0] === 'updatePlan');
  assert.deepEqual(update, ['updatePlan', 'p1', { importance: 2, text: 'x' }]);
  assert.ok(calls.some((c) => c[0] === 'addPlan'));
  assert.ok(calls.some((c) => c[0] === 'removePlan'));
  assert.ok(calls.some((c) => c[0] === 'backupBeforeWrite'));
  assert.ok(calls.some((c) => c[0] === 'atomicWriteJson'));

  const badAction = make();
  await badAction.routes.innerState(req('POST', { key: 'group:1', action: 'nope' }, agent), {}, url(), badAction.sendJson);
  assert.equal(badAction.last().status, 400);
  assert.equal(badAction.last().body.code, 'INNER_ACTION');

  const privacy = make({ scanPlansResult: { code: 'INNER_PRIVACY', error: '含证件' } });
  await privacy.routes.innerState(req('POST', { key: 'group:1' }, agent), {}, url(), privacy.sendJson);
  assert.equal(privacy.last().status, 400);
  assert.equal(privacy.last().body.code, 'INNER_PRIVACY');

  const remove = make();
  await remove.routes.innerState(req('POST', { key: 'group:1', action: 'remove-plan', planIds: ['p2'] }, agent), {}, url(), remove.sendJson);
  assert.equal(remove.last().status, 200, JSON.stringify(remove.last().body));
  assert.ok(remove.calls.some((c) => c[0] === 'removePlan' && c[1] === 'p2'));
  await remove.routes.innerState(req('POST', { key: 'group:1', action: 'remove-plan', planIds: ['missing'] }, agent), {}, url(), remove.sendJson);
  assert.equal(remove.last().status, 400);
  assert.equal(remove.last().body.code, 'PLAN_NOT_FOUND');

  const clear = make({
    innerStateRaw: {
      plans: { short: [{ id: 'done1', text: '完成了', status: 'done', importance: 5, completedAt: new Date().toISOString() }], medium: [], long: [] },
      emotions: { base: {}, custom: [] }, feelings: { base: {}, custom: [] },
    },
  });
  await clear.routes.innerState(req('POST', { key: 'group:1', action: 'clear-completed' }, agent), {}, url(), clear.sendJson);
  assert.equal(clear.last().status, 200, JSON.stringify(clear.last().body));
  assert.equal(clear.last().body.removed, 1);
  assert.ok(clear.calls.some((c) => c[0] === 'atomicWriteJson'));
}

// 心念：模型侧可增改删；请求队列收「想记一条」；缺正文/缺 id 明确报错
{
  // P46-R3：add-thought 走 withConfigLock；用临时目录承载锁文件，不往磁盘根写假角色目录。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-add-thought-'));
  const { calls, routes, sendJson, last } = make({
    chDir: tmp,
    characterPaths: () => ({ innerState: path.join(tmp, 'inner-state.json') }),
  });
  await routes.innerState(req('POST', { key: 'group:1', action: 'add-thought' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'THOUGHT_TEXT_REQUIRED');

  await routes.innerState(req('POST', { key: 'group:1', action: 'add-thought', text: '还没想好', pin: true }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  assert.equal(last().body.view, 'receipt', 'P39：写默认只回执');
  assert.equal(last().body.changed, true);
  assert.equal(last().body.state, undefined, 'P39：写回执不带整份状态');
  assert.ok(calls.some((c) => c[0] === 'atomicWriteJson'));

  // 显式 view=compact 才回状态；QQ 群仍按隔离规则不带心念。
  await routes.innerState(req('POST', { key: 'group:1', action: 'add-thought', text: '还没想好', pin: true, view: 'compact' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  assert.equal(last().body.state.thoughts.pinned.length, 0, 'P26：QQ 群回复不泄露刚写的心念');
  assert.equal(last().body.thoughtsStats.total, 0, 'P26：QQ 群 thoughtsStats 也不带心念');

  // 每次请求都重新读文件（mock 不落盘），所以改/删用带心念的初始状态。
  const seeded = make({
    innerStateRaw: {
      plans: { short: [], medium: [], long: [] },
      emotions: { base: {}, custom: [] }, feelings: { base: {}, custom: [] },
      thoughts: { pinned: [{ id: 'th-1', text: '还没想好', createdAt: new Date().toISOString() }], stream: [] },
    },
  });
  await seeded.routes.innerState(req('POST', { key: 'group:1', action: 'update-thought', id: 'th-1', pin: false, view: 'compact' }, agent), {}, url(), seeded.sendJson);
  assert.equal(seeded.last().status, 200, JSON.stringify(seeded.last().body));
  assert.equal(seeded.last().body.changed, true, '取消置顶已写入');
  assert.equal((seeded.last().body.state.thoughts.stream ?? []).length, 0, 'P26：QQ 群回复不泄露心念流水');

  await seeded.routes.innerState(req('POST', { key: 'group:1', action: 'update-thought', id: 'nope', text: 'x' }, agent), {}, url(), seeded.sendJson);
  assert.equal(seeded.last().status, 404);
  assert.equal(seeded.last().body.code, 'THOUGHT_NOT_FOUND');

  await seeded.routes.innerState(req('POST', { key: 'group:1', action: 'remove-thought' }, agent), {}, url(), seeded.sendJson);
  assert.equal(seeded.last().status, 400);
  assert.equal(seeded.last().body.code, 'THOUGHT_ID');

  await seeded.routes.innerState(req('POST', { key: 'group:1', action: 'remove-thought', thoughtIds: ['th-1'] }, agent), {}, url(), seeded.sendJson);
  assert.equal(seeded.last().status, 200);
  assert.equal(seeded.last().body.removed, 1);
  assert.equal(seeded.last().body.view, 'receipt', 'P39：删除心念默认只回执');

  // 非主循环只能提交请求：changes.thoughts 会被清洗后进队列。
  const request = make({
    requireCapability: (principal, capability) => (capability === 'inner.write'
      ? { ok: false, code: 'INNER_READONLY', error: '只读' }
      : { ok: true }),
    addInnerRequest: (...args) => { request.calls.push(['addInnerRequest', ...args]); return { ok: true, request: { id: 'r1', status: 'pending' } }; },
  });
  await request.routes.innerState(req('POST', {
    key: 'group:1', action: 'request', reason: '想记一条',
    thoughts: [{ text: '  主人刚才说的那句话  ', pin: true }, { text: '   ' }],
  }, agent), {}, url(), request.sendJson);
  const queued = request.calls.find((c) => c[0] === 'addInnerRequest');
  assert.ok(queued, 'request 应进队列');
  assert.deepEqual(queued[2].changes.thoughts, [{ text: '主人刚才说的那句话', pin: true }], '只收非空心念，pin 保留');
}

// skills：书单/权限/主循环 write；QQ 只能 request
{
  const { routes, sendJson, last } = make();
  await routes.skills(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 200);
  assert.deepEqual(last().body.entries.map((e) => e.id), ['g', 'q']);
  assert.ok(String(last().body.pointer).includes('home_skill(list)'), 'list 回工具入口');
  assert.equal(last().body.principal, 'qq');

  await routes.skills(req('GET'), {}, url('key=group:1&id=p'), sendJson);
  assert.equal(last().status, 404, '别群/私聊技巧不能按 id 读');
  assert.equal(last().body.code, 'SKILL_NOT_FOUND');

  // QQ 不能再直接写：必须走 request
  await routes.skills(req('POST', { key: 'group:1', title: '新技巧', summary: 's', body: 'b' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 403);
  assert.equal(last().body.code, 'SKILL_REQUEST_REQUIRED');

  // 主循环可写
  const main = make({ principalFor: () => ({ id: 'main', kind: 'main' }) });
  await main.routes.skills(req('POST', { key: 'subsystem:main', title: '新技巧', summary: 's', body: 'b' }, agent), {}, url(), main.sendJson);
  assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
  assert.ok(main.calls.some((c) => c[0] === 'scanSkillText'));
  assert.equal(main.calls.filter((c) => c[0] === 'backupBeforeWrite').length, 2);
  const saved = main.calls.find((c) => c[0] === 'saveSkill');
  assert.equal(saved[2].createdBy, 'main');
  assert.equal(saved[2].approvedBy, 'main');
  assert.equal(saved[2].enabled, false);

  // 程序：未启用不能 run；QQ 不能 set-enabled
  const program = make({
    skillEntry: { id: 'p1', title: '程序', kind: 'program', text: false, program: true, permissions: 1, enabled: false, code: 'module.exports = () => 1' },
    skillsIndex: { entries: [{ id: 'p1', scope: 'qq-group', title: '程序', program: true, text: false, permissions: 1, enabled: false }] },
    principalFor: () => ({ id: 'qq', kind: 'qq' }),
    requireCapability: capabilitiesMod.requireCapability,
  });
  await program.routes.skills(req('POST', { key: 'group:1', action: 'run', id: 'p1', input: {} }, agent), {}, url(), program.sendJson);
  assert.equal(program.last().status, 403);
  assert.equal(program.last().body.code, 'SKILL_PROGRAM_DISABLED');
  await program.routes.skills(req('POST', { key: 'group:1', action: 'set-enabled', id: 'p1', enabled: true }, agent), {}, url(), program.sendJson);
  assert.equal(program.last().status, 403);

  const disabled = make({ toolFlags: { skills: false } });
  await disabled.routes.skills(req('GET'), {}, url('key=group:1'), disabled.sendJson);
  assert.equal(disabled.last().status, 403);
  assert.equal(disabled.last().body.code, 'SKILL_DISABLED');
}

// memory-deep：各层读取、scope 过滤、非法层、写入
{
  const { calls, routes, sendJson, last } = make();
  await routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=short'), sendJson);
  assert.equal(last().body.layer, 'short');
  assert.deepEqual(calls.find((c) => c[0] === 'readShortTerm')[1], { key: 'group:1', limit: 40 });

  // P74-R4：主人本人 QQ 私聊（ownerQQ）走 home_memory_deep 按需直查全部非真空记忆（on-demand，读全部短时后由 policy 过滤）；
  // 默认提示词注入仍只本会话（test-memory-access-r4 覆盖）。普通 QQ/群仍只读自己的桶。
  {
    const owner = make({ ownerQQ: '1', principalFor: () => ({ id: 'qq', kind: 'qq', key: 'private:1' }) });
    await owner.routes.memoryDeep(req('GET', {}, agent), {}, url('key=private:1&layer=short'), owner.sendJson);
    assert.equal(owner.last().status, 200, JSON.stringify(owner.last().body));
    const call = owner.calls.find((c) => c[0] === 'readShortTerm')[1];
    assert.deepEqual(call, { limit: 40 }, 'P74-R4：主人 QQ 私聊 on-demand 直查读全部短时（由 policy 过滤真空/越权）');
  }
  {
    const group = make({ ownerQQ: '1', principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:1' }) });
    await group.routes.memoryDeep(req('GET', {}, agent), {}, url('key=group:1&layer=short'), group.sendJson);
    const keys = group.calls.filter((c) => c[0] === 'readShortTerm').map((c) => c[1].key);
    assert.deepEqual(keys, ['group:1'], '群聊不该读 console');
  }
  {
    const normal = make({ ownerQQ: '1', principalFor: () => ({ id: 'qq', kind: 'qq', key: 'private:2' }) });
    await normal.routes.memoryDeep(req('GET', {}, agent), {}, url('key=private:2&layer=short'), normal.sendJson);
    const keys = normal.calls.filter((c) => c[0] === 'readShortTerm').map((c) => c[1].key);
    assert.deepEqual(keys, ['private:2'], '普通私聊不该读 console');
  }
  {
    // 防伪造：群令牌即使 targetKey 写成 console，也只按令牌绑定的 group:1 读。
    const spoof = make({ ownerQQ: '1', principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:1' }) });
    await spoof.routes.memoryDeep(req('GET', {}, agent), {}, url('key=console&layer=short'), spoof.sendJson);
    const keys = spoof.calls.filter((c) => c[0] === 'readShortTerm').map((c) => c[1].key);
    assert.deepEqual(keys, ['group:1'], '群聊不能用 targetKey=console 读主循环');
  }
  {
    const bili = make({ ownerQQ: '1', principalFor: () => ({ id: 'bili', kind: 'bili', key: 'bili' }) });
    await bili.routes.memoryDeep(req('GET', {}, agent), {}, url('key=bili&layer=short'), bili.sendJson);
    const keys = bili.calls.filter((c) => c[0] === 'readShortTerm').map((c) => c[1].key);
    assert.deepEqual(keys, ['bili', 'bili-dm'], 'B站不该读 console');
  }
  {
    const main = make({ ownerQQ: '1', principalFor: () => ({ id: 'main', kind: 'main' }) });
    await main.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:main&layer=short'), main.sendJson);
    const call = main.calls.find((c) => c[0] === 'readShortTerm')[1];
    assert.deepEqual(call, { limit: 40 }, '主循环仍读全部 key');
  }
  // P74-R3：主循环写长时/关键落内围 scope（inner:inner-life），不再伪装成主人的某个 QQ 私聊。
  {
    const main = make({ ownerQQ: '1', principalFor: () => ({ id: 'main', kind: 'main' }) });
    await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'add-long', review: '主循环写的' }, agent), {}, url(), main.sendJson);
    const payload = main.calls.find((c) => c[0] === 'appendLongTerm')[2];
    assert.equal(payload.scope, 'inner:inner-life', 'P74-R3：主循环长时写内围 scope inner:inner-life');
  }
  // P74-R3：工作/普通 QQ/主人 QQ 默认都读不到 console；只有主循环现有入口（on-demand）能读内围。
  {
    const memDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p46-work-'));
    try {
      const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
      appendShortTerm(memDir, { id: 'cc-console-1', at: at(3), key: 'console', kind: 'console', text: 'CONTROL_SECRET' });
      appendShortTerm(memDir, { id: 'cc-private-1', at: at(2), key: 'private:1', kind: 'private', text: 'PRIVATE_OK' });
      const realRead = (dir, opts) => readShortTermReal(dir, opts);
      const work = make({
        chDir: memDir, ownerQQ: '1', readShortTerm: realRead,
        principalFor: () => ({ id: 'work', kind: 'subsystem', key: 'subsystem:work' }),
      });
      await work.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:work&layer=checklist'), work.sendJson);
      assert.equal(work.last().status, 200, JSON.stringify(work.last().body));
      assert.doesNotMatch(work.last().body.checklist, /cc-console-1/, '工作 checklist 不应看到 console');
      assert.doesNotMatch(work.last().body.checklist, /cc-private-1/, 'P74-R3：工作 checklist 不应看到普通私聊');
      await work.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:work&layer=short&limit=20'), work.sendJson);
      assert.equal(work.last().status, 200, JSON.stringify(work.last().body));
      assert.ok(!work.last().body.records.some((item) => item.id === 'cc-private-1'), 'P74-R3：工作 short 不应看到普通私聊');
      assert.ok(!work.last().body.records.some((item) => item.key === 'console'), '工作 short 不应看到 console');
      assert.ok(!work.last().body.rounds.some((item) => item.key === 'console'), '工作 rounds 不应看到 console');
      await work.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:work&layer=short&roundId=cc-console-1'), work.sendJson);
      assert.equal(work.last().status, 404, '工作按 roundId 读 console 应 404');
      assert.equal(work.last().body.code, 'MEMORY_ROUND');
      await work.routes.memoryDeep(req('POST', { key: 'subsystem:work', action: 'name-short', roundId: 'cc-console-1', title: '不该取到' }, agent), {}, url(), work.sendJson);
      assert.equal(work.last().status, 404, '工作给 console 取名应 404');

      const main = make({
        chDir: memDir, ownerQQ: '1', readShortTerm: realRead,
        principalFor: () => ({ id: 'main', kind: 'main' }),
      });
      await main.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:main&layer=checklist'), main.sendJson);
      assert.match(main.last().body.checklist, /cc-console-1/, '主循环 checklist 仍应看到 console');
      await main.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:main&layer=short&roundId=cc-console-1'), main.sendJson);
      assert.equal(main.last().status, 200, '主循环按 roundId 读 console 应 200');

      const owner = make({
        chDir: memDir, ownerQQ: '1', readShortTerm: realRead,
        principalFor: () => ({ id: 'qq', kind: 'qq', key: 'private:1' }),
      });
      await owner.routes.memoryDeep(req('GET', {}, agent), {}, url('key=private:1&layer=short&limit=20'), owner.sendJson);
      assert.ok(owner.last().body.records.some((item) => item.key === 'console'), 'P74-R4：主人 QQ 私聊 on-demand short 可直查 console');
      await owner.routes.memoryDeep(req('GET', {}, agent), {}, url('key=private:1&layer=short&roundId=cc-console-1'), owner.sendJson);
      assert.equal(owner.last().status, 200, 'P74-R4：主人 QQ 私聊按 roundId 读 console 应 200');
      await owner.routes.memoryDeep(req('GET', {}, agent), {}, url('key=private:1&layer=checklist'), owner.sendJson);
      assert.match(owner.last().body.checklist, /cc-console-1/, 'P74-R4：主人 QQ 私聊 on-demand checklist 可直查 console');

      const group = make({
        chDir: memDir, ownerQQ: '1', readShortTerm: realRead,
        principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:1' }),
      });
      await group.routes.memoryDeep(req('GET', {}, agent), {}, url('key=group:1&layer=short&roundId=cc-console-1'), group.sendJson);
      assert.equal(group.last().status, 404, '群聊按 roundId 读 console 应 404');
    } finally {
      try { fs.rmSync(memDir, { recursive: true, force: true }); } catch {}
    }
  }

  // P52-R9：short 也支持 q（标题/场景/参与人/正文）；无 q 时保持旧行为。
  {
    const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r9-shortq-'));
    try {
      const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
      appendShortTerm(qDir, { id: 'q-whale', at: at(40), key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', isSelf: true, speaker: '她' });
      appendShortTerm(qDir, { id: 'q-other', at: at(10), key: 'bili', kind: 'bili', text: '别的事', isSelf: true, speaker: '她' });
      const hit = make({
        chDir: qDir, readShortTerm: readShortTermReal,
        principalFor: () => ({ id: 'main', kind: 'main' }),
      });
      await hit.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:main&layer=short&q=鲸鱼'), hit.sendJson);
      assert.equal(hit.last().status, 200, JSON.stringify(hit.last().body));
      assert.equal(hit.last().body.q, '鲸鱼', '回应带 q');
      assert.ok(hit.last().body.rounds.some((item) => item.id === 'q-whale'), 'short q 命中正文');
      assert.ok(!hit.last().body.rounds.some((item) => item.id === 'q-other'), 'short q 过滤无关轮次');
      const all = make({
        chDir: qDir, readShortTerm: readShortTermReal,
        principalFor: () => ({ id: 'main', kind: 'main' }),
      });
      await all.routes.memoryDeep(req('GET', {}, agent), {}, url('key=subsystem:main&layer=short'), all.sendJson);
      assert.ok(all.last().body.rounds.length >= 2, 'short 无 q 仍返回全部轮次');
    } finally {
      try { fs.rmSync(qDir, { recursive: true, force: true }); } catch {}
    }
  }

  // P52-R10：整理草稿 list/read/apply/reject 只给主循环/工作。
  {
    const cDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r10-consolidate-'));
    try {
      const at = new Date(2026, 11, 5, 4, 0, 0).getTime();
      const sources = { 'short:s1': { kind: 'short', id: 's1', text: '在B站看了《鲸鱼》', at } };
      const draft = normalizeConsolidationDraft({
        experiences: [{ title: '看鲸鱼', review: '在B站看了《鲸鱼》', source: { kind: 'short', id: 's1' } }],
        corrections: [{ title: '旧判断', summary: '她怕冷', conclusion: '其实怕冷', source: { kind: 'short', id: 's1' } }],
        selfView: [{ subject: '主人', judgment: '嘴硬心软', evidence: '看鲸鱼', change: '原来觉得凶' }],
        questions: ['q1', 'q2', 'q3'],
      }, { now: at, config: {}, sourceIds: Object.keys(sources), sources });
      writeConsolidationDraft(cDir, draft, { now: at });

      const main = make({ chDir: cDir, ownerQQ: '1', principalFor: () => ({ id: 'main', kind: 'main' }) });
      await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'consolidate', op: 'list' }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
      assert.ok(main.last().body.drafts.some((item) => item.id === draft.id), 'list 能看到草稿');
      await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'consolidate', op: 'read', draftId: draft.id }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
      assert.ok(main.last().body.draft && main.last().body.chars <= 6000, 'read 草稿 ≤6k');
      assert.equal(main.last().body.draft.experiences[0]?.sourceId, 's1', 'op=read 返回 source 供主循环核对');
      assert.ok(main.last().body.draft.sourceIds.includes('short:s1'), 'op=read 带 sourceIds');
      await main.routes.memoryDeep(req('POST', {
        key: 'subsystem:main', action: 'consolidate', op: 'apply', draftId: draft.id,
        experiences: [0], corrections: [0],
        editedSelfView: '## 主人\n判断：嘴硬心软。\n', questions: ['q1', 'q2', 'q3'],
      }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
      assert.equal(main.last().body.status, 'applied', 'apply 标记 applied');
      const again = await main.routes.memoryDeep(req('POST', {
        key: 'subsystem:main', action: 'consolidate', op: 'apply', draftId: draft.id, experiences: [0],
      }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
      assert.equal(main.last().body.alreadyApplied, true, '重复 apply 幂等');

      const draft2 = normalizeConsolidationDraft({ experiences: [{ title: 'x', review: 'y' }] }, { now: at + 86400000, config: {} });
      writeConsolidationDraft(cDir, draft2, { now: at + 86400000 });
      await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'consolidate', op: 'reject', draftId: draft2.id, reason: '这周不整理' }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
      assert.equal(main.last().body.draft.status, 'rejected', 'reject 标记 rejected');

      const qq = make({ chDir: cDir, principalFor: () => ({ id: 'qq', kind: 'qq', key: 'private:1' }) });
      await qq.routes.memoryDeep(req('POST', { key: 'private:1', action: 'consolidate', op: 'list' }, agent), {}, url(), qq.sendJson);
      assert.equal(qq.last().status, 403, 'QQ 不能审整理草稿');
      assert.equal(qq.last().body.code, 'CONSOLIDATION_PRINCIPAL');
      await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'consolidate', op: 'nope' }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 400, '未知 op 400');
      assert.equal(main.last().body.code, 'CONSOLIDATION_OP');
      await main.routes.memoryDeep(req('POST', { key: 'subsystem:main', action: 'consolidate', op: 'read', draftId: '2099-01-01' }, agent), {}, url(), main.sendJson);
      assert.equal(main.last().status, 404, '草稿不存在 404');
    } finally {
      try { fs.rmSync(cDir, { recursive: true, force: true }); } catch {}
    }
  }

  await routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=long-index'), sendJson);
  assert.deepEqual(calls.filter((c) => c[0] === 'filterMemoryIndexByKey').at(-1), ['filterMemoryIndexByKey', 'group:1']);

  await routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=long&q=雨'), sendJson);
  assert.equal(last().body.records[0].id, 'l2');

  await routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=key'), sendJson);
  assert.equal(last().status, 200);

  const invisible = make({ scopeVisible: false });
  await invisible.routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=key&id=k1'), invisible.sendJson);
  assert.equal(invisible.last().status, 404);
  assert.equal(invisible.last().body.code, 'MEMORY_NOT_FOUND');

  await routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=bad'), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'MEMORY_LAYER');

  calls.length = 0;
  await routes.memoryDeep(req('POST', { key: 'group:1', action: 'add-long', title: '下雨的傍晚', place: ['家'], people: ['主人'], review: '今天下雨' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200);
  const longPayload = calls.find((c) => c[0] === 'appendLongTerm')[2];
  assert.equal(longPayload.scope, 'group:1');
  assert.equal(longPayload.title, '下雨的傍晚');
  assert.deepEqual(longPayload.people, ['主人']);

  const privacy = make({ memoryProblem: { code: 'MEMORY_PRIVACY', error: '含住址' } });
  await privacy.routes.memoryDeep(req('POST', { key: 'group:1', action: 'add-long', thought: '住址' }, agent), {}, url(), privacy.sendJson);
  assert.equal(privacy.last().status, 400);
  assert.equal(privacy.last().body.code, 'MEMORY_PRIVACY');

  calls.length = 0;
  await routes.memoryDeep(req('POST', { key: 'group:1', action: 'add-key', title: '一次关于记忆的讨论', style: '信件', story: '关键', summary: '关键' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200);
  const keyPayload = calls.find((c) => c[0] === 'appendCritical')[2];
  assert.equal(keyPayload.title, '一次关于记忆的讨论');
  assert.equal(keyPayload.style, '信件');
  assert.equal(keyPayload.story, '关键');

  calls.length = 0;
  await routes.memoryDeep(req('POST', { key: 'group:1', action: 'add-comment', id: 'k1', text: '这句记下了' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  assert.equal(last().body.id, 'cm1');
  const commentPayload = calls.find((c) => c[0] === 'appendCriticalComment')[2];
  assert.equal(commentPayload.id, 'k1');
  assert.equal(commentPayload.authorType, 'model');
  assert.equal(commentPayload.author, '小测');

  const commentInvisible = make({ scopeVisible: false });
  await commentInvisible.routes.memoryDeep(req('POST', { key: 'group:1', action: 'add-comment', id: 'k1', text: '看不见' }, agent), {}, url(), commentInvisible.sendJson);
  assert.equal(commentInvisible.last().status, 404);
  assert.equal(commentInvisible.last().body.code, 'MEMORY_NOT_FOUND');
}

// 模型主循环写卡限速：10 分钟最多 6 次 / 12 个字段；第 7 次 429。
{
  const { routes, sendJson, last } = make();
  for (let i = 0; i < 6; i += 1) {
    await routes.characterCard(req('POST', { key: 'group:1', patch: { ji: { identity: { realName: `名${i}` } } } }, agent), {}, url(), sendJson);
    assert.equal(last().status, 200, `第 ${i + 1} 次写入应放行`);
  }
  await routes.characterCard(req('POST', { key: 'group:1', patch: { ji: { identity: { realName: '第七次' } } } }, agent), {}, url(), sendJson);
  assert.equal(last().status, 429, '第 7 次写入应被限速');
  assert.equal(last().body.code, 'CARD_WRITE_RATE_LIMIT');
  assert.ok(last().body.retryAfterMs > 0, '必须告诉调用方多久后重试');
  assert.match(last().body.hint, /还能改\s*\d+\s*个字段\s*\/\s*\d+\s*次/, '必须写清还能改几个字段/几次');
  assert.equal(last().body.remainingFields, 6);
  assert.equal(last().body.remainingWrites, 0);
}

// add-plan：正文为空必须明确报错，不能 ok:true 但没写入。
{
  const { routes, sendJson, last, calls } = make();
  await routes.innerState(req('POST', { key: 'group:1', action: 'add-plan', layer: 'short', text: '' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'PLAN_TEXT_REQUIRED');
  await routes.innerState(req('POST', { key: 'group:1', action: 'add-plan', layer: 'short', text: '直接传 text 也能加' }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, JSON.stringify(last().body));
  assert.ok(calls.some((c) => c[0] === 'addPlan' && c[1].text === '直接传 text 也能加'), 'add-plan 应把顶层 text 传给 addPlan');
}

// P4-R4：语言模式工具端点——QQ/B站 可读，主循环/工作 403；list/read/examples 都要能用。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-lang-route-'));
  try {
    const { routes, sendJson, last } = make({
      chDir: tmp,
      principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:1' }),
      requireCapability: capabilitiesMod.requireCapability,
    });
    await routes.languageMode(req('POST', {}, agent), {}, url('key=group:1'), sendJson);
    assert.equal(last().status, 200, JSON.stringify(last().body));
    assert.equal(last().body.modes.length, 3, 'list 返回三个模式');
    assert.equal(last().body.defaults.qq, 'sim', '默认模式 sim');
    assert.ok(last().body.modes[1].variants.owner.body.includes('仿真'), 'list 带正文');
    assert.ok(last().body.modes[1].variants.owner.examples.total >= 2, 'list 带示例条数');

    await routes.languageMode(req('POST', { key: 'group:1', action: 'read', mode: 'sim', audience: 'owner' }, agent), {}, url('key=group:1'), sendJson);
    assert.equal(last().status, 200, JSON.stringify(last().body));
    assert.ok(last().body.body.includes('仿真'), 'read 返回正文');
    assert.ok(last().body.chars > 50, 'read 带字数');

    await routes.languageMode(req('POST', { key: 'group:1', action: 'examples', mode: 'sim', audience: 'owner' }, agent), {}, url('key=group:1'), sendJson);
    assert.equal(last().status, 200, JSON.stringify(last().body));
    assert.equal(last().body.total, 2, 'examples 返回两条');
    assert.equal(last().body.items[0].user, '在吗');

    await routes.languageMode(req('POST', { key: 'group:1', action: 'read', mode: 'nope', audience: 'owner' }, agent), {}, url('key=group:1'), sendJson);
    assert.equal(last().status, 400, '非法模式 400');

    await routes.languageMode(req('POST', { key: 'group:1', action: 'nope' }, agent), {}, url('key=group:1'), sendJson);
    assert.equal(last().status, 400, '未知 action 400');
    assert.equal(last().body.code, 'LANGUAGE_ACTION');

    const main = make({
      chDir: tmp,
      principalFor: () => ({ id: 'main', kind: 'subsystem' }),
      requireCapability: capabilitiesMod.requireCapability,
    });
    await main.routes.languageMode(req('POST', {}, agent), {}, url('key=subsystem:main'), main.sendJson);
    assert.equal(main.last().status, 403, '主循环不能调语言模式工具');
    assert.equal(main.last().body.code, 'SUBSYSTEM_CAPABILITY');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

{
  const { routes, sendJson, last } = make({
    requireCapability: (principal, cap) => {
      const { requireCapability: real } = capabilitiesMod;
      return real(principal, cap);
    },
    principalFor: () => ({ id: 'qq', kind: 'qq' }),
    addInnerRequest: (chDir, payload) => ({ ok: true, request: { id: 'req-1', ...payload } }),
  });
  await routes.characterCard(req('POST', { key: 'group:1', patch: { ji: { identity: { realName: '鲸' } } } }, agent), {}, url(), sendJson);
  assert.equal(last().status, 403, 'QQ 不能直接写角色卡');
  await routes.innerState(req('POST', { key: 'group:1', action: 'update', feelings: { happy: 1 } }, agent), {}, url(), sendJson);
  assert.equal(last().status, 403, 'QQ 不能直接写内心');
  assert.equal(last().body.code, 'INNER_READONLY');
  await routes.innerState(req('POST', { key: 'group:1', action: 'request', feelings: { happy: 1 } }, agent), {}, url(), sendJson);
  assert.equal(last().status, 200, 'QQ 可以提交内心请求');
  assert.equal(last().body.requested, true);

  const mainWrite = make({
    requireCapability: capabilitiesMod.requireCapability,
    principalFor: () => ({ id: 'main', kind: 'subsystem' }),
  });
  await mainWrite.routes.innerState(req('POST', { key: 'subsystem:main', action: 'update', feelings: { happy: 1 } }, agent), {}, url(), mainWrite.sendJson);
  assert.equal(mainWrite.last().status, 200, '主循环可以写内心');
  await mainWrite.routes.characterCard(req('POST', { key: 'subsystem:main', patch: { ji: { identity: { realName: '鲸' } } } }, agent), {}, url(), mainWrite.sendJson);
  assert.equal(mainWrite.last().status, 200, '主循环可以写角色卡');
}

{
  // P26：跨会话申请闭环：create → ask-owner → resolve → grant 一次；错 key/重复读拒绝。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-route-'));
  try {
    const main = make({ chDir: tmp, ownerQQ: '1', principalFor: () => ({ id: 'main', kind: 'subsystem' }) });
    await main.routes.memoryAccess(req('POST', {
      key: 'subsystem:main', action: 'create', requesterKey: 'group:1',
      query: '想读群 2 里关于猫的那段', reason: '群友在问', askId: 'cmd-1',
    }, agent), {}, url(), main.sendJson);
    assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
    const requestId = main.last().body.request.id;
    assert.equal(main.last().body.request.status, 'pending-main');

    await main.routes.memoryAccess(req('POST', { key: 'subsystem:main', action: 'ask-owner', requestId }, agent), {}, url(), main.sendJson);
    assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
    assert.equal(main.last().body.request.status, 'pending-owner');
    const sent = main.calls.find((item) => item[0] === 'sendPrivate');
    assert.ok(sent && sent[1] === 'private:1', '问主人走 QQ 私聊');
    assert.match(sent[2], /记忆申请/);
    assert.doesNotMatch(sent[2], /奶蛙/, '问主人时不能带未授权正文');

    await main.routes.memoryAccess(req('POST', {
      key: 'subsystem:main', action: 'resolve', requestId, approve: true,
      ownerAnswer: '主人说可以', text: '群 2 里那只猫叫奶蛙。',
    }, agent), {}, url(), main.sendJson);
    assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
    assert.equal(main.last().body.request.status, 'granted');
    const grantId = main.last().body.grant.id;
    assert.ok(grantId.startsWith('g-'));

    const wrong = make({ chDir: tmp, principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:2' }) });
    await wrong.routes.memoryDeep(req('GET'), {}, url('key=group:2&layer=grant&grantId=' + grantId), wrong.sendJson);
    assert.equal(wrong.last().status, 403, '错 key 不能读授权');

    const qq = make({ chDir: tmp, principalFor: () => ({ id: 'qq', kind: 'qq', key: 'group:1' }) });
    await qq.routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=grant&grantId=' + grantId), qq.sendJson);
    assert.equal(qq.last().status, 200, JSON.stringify(qq.last().body));
    assert.match(qq.last().body.content, /奶蛙/);
    await qq.routes.memoryDeep(req('GET'), {}, url('key=group:1&layer=grant&grantId=' + grantId), qq.sendJson);
    assert.equal(qq.last().status, 410);
    assert.equal(qq.last().body.code, 'GRANT_CONSUMED');

    await main.routes.memoryAccess(req('POST', {
      key: 'subsystem:main', action: 'create', requesterKey: 'group:3', query: '想读主人私聊', reason: '好奇',
    }, agent), {}, url(), main.sendJson);
    const denyId = main.last().body.request.id;
    await main.routes.memoryAccess(req('POST', { key: 'subsystem:main', action: 'ask-owner', requestId: denyId }, agent), {}, url(), main.sendJson);
    await main.routes.memoryAccess(req('POST', {
      key: 'subsystem:main', action: 'resolve', requestId: denyId, approve: false,
      reason: '这条是主人私聊，不能给群里看', ownerAnswer: '不行',
    }, agent), {}, url(), main.sendJson);
    assert.equal(main.last().status, 200);
    assert.equal(main.last().body.request.status, 'denied');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
// P46-R3：控制台发言（只回执，不写正文）。
{
  const main = make({ principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }) });
  await main.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '你好呀', asThought: true }, agent), {}, url(), main.sendJson);
  assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
  assert.equal(main.last().body.ok, true);
  assert.equal(main.last().body.accepted, true);
  assert.match(main.last().body.note, /控制台/);
  assert.ok(!main.calls.some((item) => item[0] === 'appendLongTerm' || item[0] === 'appendCritical'), '回执不写正文/记忆');

  for (const [label, principal] of [
    ['QQ', () => ({ id: 'qq', kind: 'qq', key: 'private:1' })],
    ['B站', () => ({ id: 'bili', kind: 'bili', key: 'bili' })],
    ['工作', () => ({ id: 'work', kind: 'subsystem', key: 'subsystem:work' })],
    ['画画', () => ({ id: 'paint', kind: 'subsystem', key: 'subsystem:paint' })],
  ]) {
    const other = make({ principalFor: principal });
    await other.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '越权' }, agent), {}, url(), other.sendJson);
    assert.equal(other.last().status, 403, `${label} 不能控制台发言`);
    assert.equal(other.last().body.code, 'CONSOLE_PRINCIPAL');
  }

  const anon = make({ principalFor: () => null });
  await anon.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '无令牌' }), {}, url(), anon.sendJson);
  assert.equal(anon.last().status, 403);
  assert.equal(anon.last().body.code, 'CONSOLE_PRINCIPAL');

  const main2 = make({ principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }) });
  for (const [label, body] of [
    ['空正文', { key: 'subsystem:main', text: '   ' }],
    ['超长', { key: 'subsystem:main', text: '字'.repeat(4001) }],
    ['asThought 非布尔', { key: 'subsystem:main', text: '好', asThought: 'true' }],
  ]) {
    await main2.routes.consoleSay(req('POST', body, agent), {}, url(), main2.sendJson);
    assert.equal(main2.last().status, 400, label);
    assert.equal(main2.last().body.code, 'CONSOLE_TEXT', label);
  }
  await main2.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '好'.repeat(4000) }, agent), {}, url(), main2.sendJson);
  assert.equal(main2.last().status, 200, '4000 字是上限内');
  await main2.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '好' }, agent), {}, url(), main2.sendJson);
  assert.equal(main2.last().status, 200, 'asThought 可省略');
}

// P59-R16：群发言同步闸门——被拒必须回非 2xx（让 home_console_say 工具直接失败）。
{
  const seen = [];
  const reject = (code, status, error) => ({
    ok: false, code, status, error, hint: '稍后再试',
  });
  const main = make({
    principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }),
    groupSpeechGate: (args) => { seen.push(args); return { ok: true }; },
  });
  await main.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '群里见', room: 'room-home' }, agent), {}, url(), main.sendJson);
  assert.equal(main.last().status, 200, JSON.stringify(main.last().body));
  assert.equal(main.last().body.accepted, true);
  assert.equal(main.last().body.room, 'room-home', '回执原样带房间 id');
  assert.match(main.last().body.note, /群/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].roomId, 'room-home');
  assert.equal(seen[0].characterId, 'char-1', '闸门拿到反解后的角色 id');
  assert.equal(seen[0].text, '群里见');

  // 不带 room：完全不走群闸门（P46 行为不变）。
  const before = seen.length;
  await main.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '控制台' }, agent), {}, url(), main.sendJson);
  assert.equal(main.last().status, 200);
  assert.equal(seen.length, before, '不带 room 不调群闸门');
  assert.equal(main.last().body.room, undefined);

  // 闸门没接好：fail-closed，不假装成功。
  const noGate = make({ principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }) });
  await noGate.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '群里见', room: 'room-home' }, agent), {}, url(), noGate.sendJson);
  assert.equal(noGate.last().status, 500);
  assert.equal(noGate.last().body.code, 'GROUP_DATA');

  // 房间 id 格式不对：400，且不调闸门。
  const invalidSeen = [];
  const invalid = make({
    principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }),
    groupSpeechGate: (args) => { invalidSeen.push(args); return { ok: true }; },
  });
  await invalid.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '坏房间', room: '../etc' }, agent), {}, url(), invalid.sendJson);
  assert.equal(invalid.last().status, 400);
  assert.equal(invalid.last().body.code, 'GROUP_ROOM_NOT_FOUND');
  assert.equal(invalidSeen.length, 0);

  for (const [label, code, status] of [
    ['非成员', 'GROUP_NOT_MEMBER', 403],
    ['限频', 'GROUP_RATE_LIMIT', 429],
    ['冷却', 'GROUP_CHARACTER_SILENT', 409],
    ['太长', 'GROUP_TOO_LONG', 400],
  ]) {
    const gate = make({
      principalFor: () => ({ id: 'main', kind: 'main', key: 'subsystem:main' }),
      groupSpeechGate: () => reject(code, status, `${label}被拒`),
    });
    await gate.routes.consoleSay(req('POST', { key: 'subsystem:main', text: '群里见', room: 'room-home' }, agent), {}, url(), gate.sendJson);
    assert.equal(gate.last().status, status, `${label}的 HTTP 状态`);
    assert.equal(gate.last().body.ok, false, `${label} ok=false`);
    assert.equal(gate.last().body.code, code, `${label} code 原样`);
    assert.equal(gate.last().body.error, `${label}被拒`);
    assert.equal(gate.last().body.hint, '稍后再试');
  }

  // MCP 工具面：home_console_say 有 room 参数并把 room 传给桥接。
  const mcp = fs.readFileSync(path.join(here, '..', 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const toolBlock = mcp.slice(mcp.indexOf("'home_console_say'"), mcp.indexOf("'home_prompt'"));
  assert.match(toolBlock, /room: z\.string\(\)\.max\(64\)/, 'schema 有 room');
  assert.match(toolBlock, /\.\.\.\(room \? \{ room \} : \{\}\)/, 'room 传进 body');
}
console.log('✓ test-bridge-social-v2-home-tools');
