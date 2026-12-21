#!/usr/bin/env node
/**
 * test-memory-boundary.mjs —— P74-R3 记忆边界矩阵（读者 × 目标类别 × 同会话/跨会话/批准后旧后门）。
 *
 * 覆盖：
 *  1. 主循环：默认只注入内围（console/手机/内围 long+key）；on-demand 现有入口读全部非真空。
 *  2. 普通 QQ/微信私聊、群：只本会话；跨会话直读（roundId/id/长时/key/归档/小抄）一律拒绝；
 *     主人本人 QQ 私聊默认也只本会话，不再自动带 console/B站/bili-dm。
 *  3. 群 + 批准后也拿不到私聊/内心/控制台/别的群/手机内围（memoryAccess resolve 快照按 requester 过 policy）。
 *  4. 手机内围特例：新写入 mobile:group:<roomId> + innerScope 元数据；旧 group:room-* 记录仍归内围；外部 QQ/微信群读不到。
 *  5. 真空：含密钥的短时消息/长时/关键/授权 text 不进任何响应 JSON 或提示词清单（读盘后立即过滤）。
 *  6. 旧数据兼容：旧 QQ 私聊/群 scope 仍归各自边界；旧主循环写的 private:<owner>（subsystem=main）归主循环内围。
 *  7. 工作/B站 自己的平台数据保留，互不串、不读聊天内围。
 *  8. 响应 JSON 断言（home_memory_deep 实际路由），不是只看函数返回值。
 *
 * 全程临时目录夹具，不触真实 data/、不发消息、不启动进程。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  appendShortTerm, readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
  searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical, criticalCategories,
  groupShortTermRounds, readCriticalComments,
} from '../src/memory-v2.js';
import {
  appendLongMemory, appendKeyMemory, appendCommentMemory,
} from '../src/memory-write-service.js';
import { scanMemoryText } from '../src/character-home-guard.js';
import { renderMemoryChecklist, renderRecentMemorySections } from '../src/memory-digest.js';
import { sessionNoteReadable, hasVacuumSecret } from '../src/memory-policy.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-boundary-'));
let passed = 0;
function ok(cond, label) {
  if (!cond) { console.error(`❌ ${label}`); process.exitCode = 1; throw new Error(label); }
  passed += 1;
}
const jsonOf = (value) => JSON.stringify(value);

try {
  const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
  // ── 夹具：每个会话/来源各一条唯一哨兵 ────────────────────────────────
  const shortRows = [
    ['s-console', 'console', 'console', 'CONSOLE_INNER_OK', {}],
    ['s-private1', 'private:1', 'private', 'PRIVATE_ONE_OK', {}],
    ['s-private2', 'private:2', 'private', 'PRIVATE_TWO_OK', {}],
    ['s-group1', 'group:1', 'group', 'GROUP_ONE_OK', {}],
    ['s-group2', 'group:2', 'group', 'GROUP_TWO_OK', {}],
    ['s-wx-p', 'wechat:acct:private:alice', 'private', 'WX_ALICE_OK', {}],
    ['s-wx-g', 'wechat:acct:group:g1', 'group', 'WX_GROUP_OK', {}],
    ['s-bili', 'bili', 'bili', 'BILI_PUBLIC_OK', {}],
    ['s-mobile-new', 'mobile:group:room-home', 'group', 'MOBILE_NEW_OK', { innerScope: 'inner.mobile-room', channel: 'mobile', mobileRoom: true }],
    ['s-mobile-legacy', 'group:room-home', 'group', 'MOBILE_LEGACY_OK', {}],
    ['s-console-secret', 'console', 'console', 'KEY_LEAK token=sk-abcdefghijklmnop123456', {}],
  ];
  for (const [id, key, kind, text, extra] of shortRows) {
    appendShortTerm(root, { id, key, kind, text, at: at(5), ...extra });
  }
  const long = {};
  for (const [name, scope, extra = {}] of [
    ['inner', 'inner:inner-life', {}],
    ['ownerWords', 'inner:owner-words', {}],
    ['private1', 'private:1', {}],
    ['private2', 'private:2', {}],
    ['group1', 'group:1', {}],
    ['group2', 'group:2', {}],
    ['wxP', 'wechat:acct:private:alice', {}],
    ['wxG', 'wechat:acct:group:g1', {}],
    ['mobileNew', 'mobile:group:room-home', {}],
    ['mobileLegacy', 'group:room-home', {}],
    ['bili', 'bili', {}],
    ['work', 'work', {}],
    ['legacyMain', 'private:1', { subsystem: 'main' }],
  ]) {
    const result = appendLongMemory(root, {
      title: `LONG_${name}_TITLE`, review: `LONG_${name}_BODY`, scope, at: at(60), ...extra,
    }, { source: 'fixture' });
    ok(result?.ok === true, `夹具长时 ${name} 写入`);
    long[name] = result.entry;
  }
  const vacuumLong = appendLongMemory(root, {
    title: 'VACUUM_LONG_TITLE', review: '这里有 token=sk-vacuumvacuumvacuum123456', scope: 'inner:inner-life', at: at(60),
  }, { source: 'fixture' }).entry;
  const key = {};
  for (const [name, scope, extra = {}] of [
    ['private1', 'private:1', { category: 'highlights' }],
    ['group1', 'group:1', { category: 'highlights' }],
    ['mobile', 'mobile:group:room-home', { category: 'highlights' }],
    ['inner', 'inner:inner-life', { category: 'highlights' }],
    ['secrets', 'inner:inner-life', { category: 'secrets' }],
  ]) {
    const result = appendKeyMemory(root, {
      title: `KEY_${name}_TITLE`, summary: `KEY_${name}_SUMMARY`, scope, time: [at(60).slice(0, 10)], ...extra,
    }, { source: 'fixture' });
    ok(result?.ok === true, `夹具关键 ${name} 写入`);
    key[name] = result.entry;
  }
  const rounds = groupShortTermRounds(readShortTerm(root, { hours: 24 * 365, maxEvents: 5000 }), { gapMinutes: 30, limit: 0 });
  const roundOf = (rowId) => rounds.find((round) => (round.messages ?? []).some((item) => item.id === rowId));
  const roundConsole = roundOf('s-console');
  const roundPrivate1 = roundOf('s-private1');
  const roundGroup1 = roundOf('s-group1');

  // ── 路由夹具：真实 memory 模块注入（不是假返回），只 stub 无关的卡片/内心/技巧 ──
  let principal = { id: 'main', kind: 'main' };
  let last = null;
  const noop = () => {};
  const routes = createSocialV2HomeToolRoutes({
    readBody: async (req) => req.body ?? {},
    atomicWriteJson: noop,
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    principalFor: () => principal,
    requireCapability: null,
    currentCharacterDir: () => root,
    readCurrentCharacter: () => ({ id: 'char-fixture', name: '夹具' }),
    characterPaths: () => ({ innerState: path.join(root, 'inner-state.json'), memoryDir: path.join(root, 'memory'), memoryV2Dir: path.join(root, 'memory-v2') }),
    readCharacterCard: () => ({ values: {}, fieldMeta: {}, legacy: {} }),
    writeCharacterCard: noop, applyCardPatch: noop, cardStats: () => ({}), renderCharacterCard: () => '',
    projectCardValues: () => ({}), filterFieldMeta: () => ({}), scanCard: () => null, backupBeforeWrite: () => '',
    normalizeInnerState: (raw) => raw || { plans: { short: [], medium: [], long: [] } },
    renderInnerState: () => '', innerStats: () => ({}),
    setEmotion: noop, setFeeling: noop, addPlan: noop, updatePlan: noop, removePlan: noop,
    addThought: noop, updateThought: noop, removeThought: noop, applyThoughtLimits: noop, thoughtsStats: () => ({}),
    normalizeThoughtConfig: (raw) => raw || {}, findThought: () => null,
    normalizePlanCaps: (raw) => raw || {}, findPlan: () => null, countActivePlans: () => ({}), completedBuckets: () => [],
    clearCompletedPlans: noop, getPlanCaps: () => ({}),
    addCustomEmotion: noop, addCustomFeeling: noop, innerSizeProblem: () => null, scanPlans: () => null, scanThoughts: () => null,
    readSkillsIndex: () => ({ entries: [] }), renderSkillsIndex: () => '', readSkill: () => null, saveSkill: () => ({}),
    visibleSkillEntries: () => [], runSkillCode: async () => ({ ok: true }), sanitizeSkillId: (x) => String(x),
    // P74-R4：这里把 ownerQQ 设成夹具之外的 999，让 private:1/private:2 都是普通 QQ 私聊（主人本人按需直查在 test-memory-access-r4 覆盖）。
    scanSkillText: () => null, getCfg: () => ({ ownerQQ: '999', characterHome: { memory: {}, skills: {} } }),
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical, criticalCategories,
    appendLongMemory, appendKeyMemory, scanMemoryText, readCriticalComments, appendCommentMemory,
  });
  function req(method, body = {}, token = 'tok') {
    return { method, headers: { 'x-agent-token': token }, body };
  }
  function urlOf(query) {
    return { searchParams: new URLSearchParams(query) };
  }
  const sendJson = (body, status = 200) => { last = { body, status }; return last; };
  async function deepAs(who, query, method = 'GET', body = null) {
    principal = who;
    last = null;
    if (method === 'GET') {
      const keyName = query.split('&')[0].split('=')[1];
      await routes.memoryDeep(req('GET'), {}, urlOf(query), sendJson);
      return last;
    }
    await routes.memoryDeep(req('POST', { key: keyName ?? body?.key, ...body }), {}, urlOf(''), sendJson);
    return last;
  }
  async function postJson(who, body) {
    principal = who;
    last = null;
    await routes.memoryDeep(req('POST', body), {}, urlOf(''), sendJson);
    return last;
  }

  const MAIN = { id: 'main', kind: 'main' };
  const QQ = (k) => ({ id: 'qq', kind: 'qq', key: k });
  // P74-R5：微信面 home_memory_deep/home_memory_access 必须使用会话令牌（绑定单会话 key），角色令牌（subsystem）会被 403。
  const WX = (k) => ({ id: 'wechat', kind: 'wechat-session', key: k });
  const BILI = { id: 'bili', kind: 'bili', key: 'bili' };
  const WORK = { id: 'work', kind: 'subsystem', key: 'subsystem:work' };
  const textOf = (res) => jsonOf(res.body);
  const has = (res, marker) => textOf(res).includes(marker);

  // ── 1. 主循环 on-demand：全部非真空，真空一律不在响应 JSON ─────────────
  {
    const res = await deepAs(MAIN, 'key=subsystem:main&layer=short&limit=100');
    ok(res.status === 200, '主循环 short 200');
    for (const marker of ['CONSOLE_INNER_OK', 'PRIVATE_ONE_OK', 'GROUP_ONE_OK', 'WX_ALICE_OK', 'BILI_PUBLIC_OK', 'MOBILE_NEW_OK', 'MOBILE_LEGACY_OK']) {
      ok(has(res, marker), `主循环 on-demand 可读 ${marker}`);
    }
    ok(!has(res, 'KEY_LEAK') && !has(res, 'sk-abcdefghijklmnop123456'), '真空：含密钥的短时消息不进主循环响应 JSON');
    const list = await deepAs(MAIN, 'key=subsystem:main&layer=long-index');
    ok(list.status === 200, '主循环 long-index 200');
    for (const marker of ['LONG_inner_TITLE', 'LONG_private1_TITLE', 'LONG_group1_TITLE', 'LONG_mobileLegacy_TITLE', 'LONG_bili_TITLE', 'LONG_work_TITLE']) {
      ok(has(list, marker), `主循环 long-index 含 ${marker}`);
    }
    ok(!has(list, 'VACUUM_LONG_TITLE'), '真空：含密钥的长时不进 long-index JSON');
    const keys = await deepAs(MAIN, 'key=subsystem:main&layer=key-index');
    ok(has(keys, 'KEY_private1_TITLE') && has(keys, 'KEY_inner_TITLE'), '主循环 key-index 含普通关键');
    ok(!has(keys, 'KEY_secrets_TITLE') && !has(keys, 'KEY_secrets_SUMMARY'), '真空：secrets 类关键不进 key-index JSON');
    const vacuumId = await deepAs(MAIN, `key=subsystem:main&layer=long&id=${vacuumLong.id}`);
    ok(vacuumId.status === 404 && !has(vacuumId, 'sk-vacuumvacuum'), '真空：按 id 直读含密钥长时也只给 404，JSON 无正文');
    const secretKeyId = await deepAs(MAIN, `key=subsystem:main&layer=key&id=${key.secrets.id}`);
    ok(secretKeyId.status === 404 && !has(secretKeyId, 'KEY_secrets'), '真空：按 id 直读 secrets 关键 404');
    const archive = await deepAs(MAIN, 'key=subsystem:main&layer=digital&q=LONG_');
    ok(archive.status === 200, '主循环 digital 200');
    ok(!has(archive, 'VACUUM_LONG_TITLE'), '真空：归档索引也不含含密钥条目');
  }

  // ── 2. 主循环默认提示词：只注入内围（不是 on-demand） ─────────────────
  {
    const recent = renderRecentMemorySections(root, { mode: 'all', now: Date.now(), maxRounds: 20, limitChars: 4000 }).text;
    ok(recent.includes('CONSOLE_INNER_OK'), '默认最近记忆含控制台内围');
    ok(recent.includes('MOBILE_NEW_OK') && recent.includes('MOBILE_LEGACY_OK'), '默认最近记忆含手机内围（新/旧）');
    for (const marker of ['PRIVATE_ONE_OK', 'GROUP_ONE_OK', 'WX_ALICE_OK', 'BILI_PUBLIC_OK', 'KEY_LEAK']) {
      ok(!recent.includes(marker), `默认最近记忆不含 ${marker}`);
    }
    const checklist = renderMemoryChecklist(root, { mode: 'all', key: '', platform: 'main', now: Date.now(), readMode: 'default' });
    ok(checklist.includes('LONG_inner_TITLE') || checklist.includes('LONG_ownerWords_TITLE') || checklist.includes('LONG_mobileNew_TITLE'), '默认主循环清单含内围长时');
    ok(!checklist.includes('LONG_private1_TITLE'), '默认主循环清单不含普通私聊长时');
    ok(!checklist.includes('LONG_group1_TITLE'), '默认主循环清单不含外部群长时');
    ok(!checklist.includes('LONG_bili_TITLE'), '默认主循环清单不含 B站平台记录');
    ok(!checklist.includes('VACUUM_LONG_TITLE') && !checklist.includes('KEY_secrets_TITLE'), '默认主循环清单真空过滤');
    // 主循环提示词入口（指针）不含任何记忆线索/正文
    const pointer = renderMemoryChecklist(root, { mode: 'owner', key: '', platform: 'main', now: Date.now() });
    ok(!pointer.includes('PRIVATE_ONE_OK') && !pointer.includes('GROUP_ONE_OK'), '主循环默认不自动灌外部会话正文');
  }

  // ── 3. 普通 QQ 私聊 / 群：只本会话；跨会话直读一律拒绝 ────────────────
  {
    const p1 = await deepAs(QQ('private:1'), 'key=private:1&layer=short&limit=100');
    ok(p1.status === 200, 'QQ private:1 short 200');
    ok(has(p1, 'PRIVATE_ONE_OK'), 'QQ 私聊读到自己');
    for (const marker of ['CONSOLE_INNER_OK', 'PRIVATE_TWO_OK', 'GROUP_ONE_OK', 'WX_ALICE_OK', 'BILI_PUBLIC_OK', 'MOBILE_NEW_OK', 'MOBILE_LEGACY_OK', 'KEY_LEAK']) {
      ok(!has(p1, marker), `QQ 私聊 default 不含 ${marker}`);
    }
    const p1Long = await deepAs(QQ('private:1'), 'key=private:1&layer=long-index');
    ok(has(p1Long, 'LONG_private1_TITLE') && !has(p1Long, 'LONG_legacyMain_TITLE'), 'QQ 私聊 long-index 只含自己的记录（旧主循环写的 private:<owner> 归主循环内围，不灌给它）');
    ok(!has(p1Long, 'LONG_private2_TITLE') && !has(p1Long, 'LONG_group1_TITLE') && !has(p1Long, 'LONG_inner_TITLE') && !has(p1Long, 'VACUUM_LONG_TITLE'), 'QQ 私聊 long-index 不含别的私聊/群/内围/真空');
    const p1Keys = await deepAs(QQ('private:1'), 'key=private:1&layer=key-index');
    ok(has(p1Keys, 'KEY_private1_TITLE') && !has(p1Keys, 'KEY_group1_TITLE') && !has(p1Keys, 'KEY_inner_TITLE') && !has(p1Keys, 'KEY_secrets_TITLE'), 'QQ 私聊 key-index 只含本私聊关键');
    // 主人本人 QQ 私聊（ownerQQ=1）默认也一样：不带 console / B站 / bili-dm
    const ownerP1 = await deepAs(QQ('private:1'), 'key=private:1&layer=short&limit=100');
    ok(!has(ownerP1, 'CONSOLE_INNER_OK') && !has(ownerP1, 'BILI_PUBLIC_OK') && !has(ownerP1, 'GROUP_ONE_OK'), '主人 QQ 私聊默认只本会话');
    // 跨会话直读（旧后门）：roundId / 长时 id / 关键 id / 搜索
    principal = QQ('private:2');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:2&layer=short&roundId=${roundPrivate1.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'PRIVATE_ONE_OK'), 'QQ 私聊读别的私聊 roundId → 404 且响应无正文');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:2&layer=long&id=${long.private1.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'LONG_private1_BODY'), 'QQ 私聊读别的私聊长时 id → 404 且响应无正文');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:2&layer=key&id=${key.private1.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'KEY_private1_SUMMARY'), 'QQ 私聊读别的私聊关键 id → 404 且响应无正文');
    const searched = await deepAs(QQ('private:2'), 'key=private:2&layer=long&q=PRIVATE_ONE');
    ok(!has(searched, 'LONG_private1_TITLE') && !has(searched, 'LONG_private1_BODY'), 'QQ 私聊搜索跨会话长时无结果');
    const p2 = await deepAs(QQ('private:2'), 'key=private:2&layer=short&limit=100');
    ok(has(p2, 'PRIVATE_TWO_OK') && !has(p2, 'PRIVATE_ONE_OK'), 'QQ private:2 只读到自己');
    const g1 = await deepAs(QQ('group:1'), 'key=group:1&layer=short&limit=100');
    ok(g1.status === 200 && has(g1, 'GROUP_ONE_OK'), 'QQ 群读到自己');
    for (const marker of ['PRIVATE_ONE_OK', 'PRIVATE_TWO_OK', 'CONSOLE_INNER_OK', 'GROUP_TWO_OK', 'MOBILE_NEW_OK', 'MOBILE_LEGACY_OK', 'WX_ALICE_OK', 'BILI_PUBLIC_OK']) {
      ok(!has(g1, marker), `QQ 群不含 ${marker}`);
    }
    const g1Long = await deepAs(QQ('group:1'), 'key=group:1&layer=long-index');
    ok(has(g1Long, 'LONG_group1_TITLE') && !has(g1Long, 'LONG_group2_TITLE') && !has(g1Long, 'LONG_private1_TITLE') && !has(g1Long, 'LONG_inner_TITLE') && !has(g1Long, 'LONG_mobileNew_TITLE'), 'QQ 群 long-index 只含本群');
    const g1Keys = await deepAs(QQ('group:1'), 'key=group:1&layer=key-index');
    ok(has(g1Keys, 'KEY_group1_TITLE') && !has(g1Keys, 'KEY_private1_TITLE') && !has(g1Keys, 'KEY_inner_TITLE') && !has(g1Keys, 'KEY_secrets_TITLE'), 'QQ 群 key-index 只含本群');
  }

  // ── 4. 微信对称：私聊/群只本会话；跨微信/QQ 都不通 ─────────────────────
  {
    const wp = await deepAs(WX('wechat:acct:private:alice'), 'key=wechat:acct:private:alice&layer=short&limit=100');
    ok(wp.status === 200 && has(wp, 'WX_ALICE_OK'), '微信私聊读到自己的');
    for (const marker of ['CONSOLE_INNER_OK', 'PRIVATE_ONE_OK', 'GROUP_ONE_OK', 'WX_GROUP_OK', 'BILI_PUBLIC_OK', 'MOBILE_NEW_OK', 'KEY_LEAK']) {
      ok(!has(wp, marker), `微信私聊不含 ${marker}`);
    }
    const wpLong = await deepAs(WX('wechat:acct:private:alice'), 'key=wechat:acct:private:alice&layer=long-index');
    ok(has(wpLong, 'LONG_wxP_TITLE') && !has(wpLong, 'LONG_wxG_TITLE') && !has(wpLong, 'LONG_private1_TITLE') && !has(wpLong, 'LONG_inner_TITLE'), '微信私聊 long-index 只含自己');
    const wg = await deepAs(WX('wechat:acct:group:g1'), 'key=wechat:acct:group:g1&layer=short&limit=100');
    ok(wg.status === 200 && has(wg, 'WX_GROUP_OK') && !has(wg, 'WX_ALICE_OK') && !has(wg, 'GROUP_ONE_OK') && !has(wg, 'CONSOLE_INNER_OK'), '微信群只本群');
    const wgLong = await deepAs(WX('wechat:acct:group:g1'), 'key=wechat:acct:group:g1&layer=long-index');
    ok(has(wgLong, 'LONG_wxG_TITLE') && !has(wgLong, 'LONG_wxP_TITLE') && !has(wgLong, 'LONG_group1_TITLE'), '微信群 long-index 只自己的');
    // 微信会话读别处 scope 的 roundId/id
    principal = WX('wechat:acct:group:g1');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=wechat:acct:group:g1&layer=short&roundId=${roundPrivate1.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'PRIVATE_ONE_OK'), '微信群按 roundId 读 QQ 私聊 → 404');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=wechat:acct:group:g1&layer=long&id=${long.wxP.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'LONG_wxP_BODY'), '微信群读微信私聊长时 id → 404');
    // QQ 读不了微信：QQ private:1 读 wxP 的 roundId
    principal = QQ('private:1');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:1&layer=long&id=${long.wxP.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'LONG_wxP_BODY'), 'QQ 私聊读微信长时 id → 404');
  }

  // ── 5. 工作 / B站：保留自己的平台数据，不读聊天内围 ─────────────────
  {
    const bili = await deepAs(BILI, 'key=bili&layer=short&limit=100');
    ok(bili.status === 200 && has(bili, 'BILI_PUBLIC_OK'), 'B站读自己的平台记录');
    for (const marker of ['CONSOLE_INNER_OK', 'PRIVATE_ONE_OK', 'GROUP_ONE_OK', 'MOBILE_NEW_OK', 'WX_ALICE_OK']) {
      ok(!has(bili, marker), `B站不读 ${marker}`);
    }
    const biliLong = await deepAs(BILI, 'key=bili&layer=long-index');
    ok(has(biliLong, 'LONG_bili_TITLE') && !has(biliLong, 'LONG_inner_TITLE') && !has(biliLong, 'LONG_private1_TITLE') && !has(biliLong, 'LONG_work_TITLE'), 'B站 long-index 只含自己的');
    const work = await deepAs(WORK, 'key=subsystem:work&layer=short&limit=100');
    ok(work.status === 200 && !has(work, 'PRIVATE_ONE_OK') && !has(work, 'CONSOLE_INNER_OK') && !has(work, 'GROUP_ONE_OK'), '工作读不到任何聊天短时');
    const workLong = await deepAs(WORK, 'key=subsystem:work&layer=long-index');
    ok(has(workLong, 'LONG_work_TITLE') && !has(workLong, 'LONG_inner_TITLE') && !has(workLong, 'LONG_private1_TITLE') && !has(workLong, 'LONG_bili_TITLE'), '工作 long-index 只含自己的任务/平台记录');
    const workWrite = await postJson(WORK, { key: 'subsystem:work', action: 'add-long', title: 'WORK_TASK_MEMO', review: 'WORK_TASK_BODY' });
    ok(workWrite.status === 200 && workWrite.body.ok === true, '工作写自己的任务记录仍可用');
    const workScoped = readLongTerm(root, { limit: 100, key: '', mode: 'default', reader: 'work' });
    ok(workScoped.some((entry) => entry.title === 'WORK_TASK_MEMO' && entry.scope === 'work'), '工作新写入 scope=work（自己的 outer.work-progress）');
    const mainSeesWork = readLongTerm(root, { limit: 100, key: '', mode: 'on-demand', reader: 'main' });
    ok(mainSeesWork.some((entry) => entry.title === 'WORK_TASK_MEMO'), '主循环 on-demand 可查工作任务记录');
    const mainDefaultWork = renderMemoryChecklist(root, { mode: 'all', key: '', platform: 'main', now: Date.now(), readMode: 'default' });
    ok(!mainDefaultWork.includes('WORK_TASK_MEMO'), '工作任务记录不自动灌进主循环默认提示词');
  }

  // ── 6. QQ 群批准后旧后门：memory_access 快照按 requester 过 policy ─────
  {
    principal = MAIN;
    const mk = async (requesterKey) => {
      principal = MAIN;
      last = null;
      await routes.memoryAccess(req('POST', { key: 'subsystem:main', action: 'create', requesterKey, query: '想看别的会话', reason: '测试' }), {}, urlOf(''), sendJson);
      if (!(last.status === 200 && last.body.ok === true)) console.error('create result', jsonOf(last));
      ok(last.status === 200 && last.body.ok === true, `memory_access 建档 ${requesterKey}`);
      return last.body.request.id;
    };
    const approve = async (requestId, items, text = '') => {
      principal = MAIN;
      last = null;
      await routes.memoryAccess(req('POST', { key: 'subsystem:main', action: 'resolve', requestId, approve: true, items, ...(text ? { text } : {}) }), {}, urlOf(''), sendJson);
      return last;
    };
    // 群申请：任何跨会话条目 + 内围 + 控制台原文都拿不到（grant 无法建立）
    const gReq = await mk('group:1');
    const gDenied = await approve(gReq, [{ layer: 'long', id: long.private1.id }, { layer: 'long', id: long.inner.id }]);
    ok(gDenied.status === 400 && gDenied.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED', '群申请：私聊/内围条目不进快照，grant 建不起来');
    ok(!has(gDenied, 'PRIVATE_ONE') && !has(gDenied, 'LONG_private1_BODY') && !has(gDenied, 'LONG_inner_BODY'), '群申请拒绝响应 JSON 无正文');
    // 群只能读本群：批准本群自己的条目可以，但拿不到别的群/私聊
    const gOwnReq = await mk('group:1');
    const gOwn = await approve(gOwnReq, [{ layer: 'long', id: long.group1.id }, { layer: 'long', id: long.group2.id }]);
    ok(gOwn.status === 200 && gOwn.body.ok === true, '群可被批准读本群自己的条目');
    const gGrantId = gOwn.body.grant?.id || gOwn.body.grantId || '';
    ok(Boolean(gGrantId), '群本群授权拿到 grant id');
    principal = QQ('group:1');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=group:1&layer=grant&grantId=${gGrantId}`), sendJson);
    ok(last.status === 200 && has(last, 'LONG_group1_BODY') && !has(last, 'LONG_group2_BODY') && !has(last, 'PRIVATE_ONE'), '群消费授权只得到本群内容，别的群/私聊不在 JSON');
    // 直接 text 夹带私聊原文/密钥：一律拒绝
    const pVacReq = await mk('private:1');
    const pVacuum = await approve(pVacReq, [], '帮忙写 token=sk-vacuumvacuumvacuum123456');
    ok(pVacuum.status === 400 && pVacuum.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED', '授权 text 含密钥 → 整份拒绝');
    // 普通私聊经主人批准可一次性读别处（policy: outer.other-external-chats → approved-once）；群永远不行（上面已测）。
    const pOtherReq = await mk('private:1');
    const pOther = await approve(pOtherReq, [{ layer: 'long', id: long.private2.id }, { layer: 'long', id: long.group2.id }]);
    ok(pOther.status === 200 && pOther.body.ok === true, '普通私聊经批准可一次性读别处（群/别的私聊内容只在显式批准后）');
    const pOwnReq = await mk('private:1');
    const pOwn = await approve(pOwnReq, [{ layer: 'long', id: long.private1.id }], 'APPROVED_PRIVATE_ONCE');
    ok(pOwn.status === 200 && pOwn.body.ok === true, '普通私聊本私聊内容可被批准');
    const pGrantId = pOwn.body.grant?.id || pOwn.body.grantId || '';
    principal = QQ('private:2');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:2&layer=grant&grantId=${pGrantId}`), sendJson);
    ok(last.status === 403 && !has(last, 'APPROVED_PRIVATE_ONCE') && !has(last, 'LONG_private1_BODY'), '别的私聊不能消费这份授权（响应无正文）');
    principal = QQ('private:1');
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:1&layer=grant&grantId=${pGrantId}`), sendJson);
    ok(last.status === 200 && has(last, 'APPROVED_PRIVATE_ONCE'), '申请方本人可消费一次性授权');
  }

  // ── 7. 旧数据兼容 + 小抄判定（同一 policy） ───────────────────────────
  {
    const oldMain = readLongTerm(root, { limit: 100, key: '', mode: 'default', reader: 'main' });
    ok(oldMain.some((entry) => entry.title === 'LONG_legacyMain_TITLE'), '旧主循环写 private:<owner>（subsystem=main）归主循环内围，默认可见');
    ok(!oldMain.some((entry) => entry.title === 'LONG_private1_TITLE'), '旧普通私聊记录不因撞同一 key 自动进主循环默认');
    ok(readShortTerm(root, { key: 'mobile:group:room-home' }).some((row) => row.text === 'MOBILE_NEW_OK'), '新手机群 key 可读');
    ok(readShortTerm(root, { key: 'group:room-home' }).some((row) => row.text === 'MOBILE_LEGACY_OK'), '旧手机群 key 记录仍在原处（不迁移正文）');
    // 小抄判定
    ok(sessionNoteReadable({ principal: { id: 'qq' }, key: 'private:1', targetKey: 'private:1' }) === true, 'QQ 私聊可读自己的小抄');
    ok(sessionNoteReadable({ principal: { id: 'qq' }, key: 'private:1', targetKey: 'private:2' }) === false, 'QQ 私聊不可读别的小抄');
    ok(sessionNoteReadable({ principal: { id: 'qq' }, key: 'group:1', targetKey: 'private:1' }) === false, 'QQ 群不可读私聊小抄');
    ok(sessionNoteReadable({ principal: { id: 'qq' }, key: 'group:1', targetKey: 'group:2' }) === false, 'QQ 群不可读别群小抄');
    ok(sessionNoteReadable({ principal: { id: 'wechat' }, key: 'wechat:acct:group:g1', targetKey: 'wechat:acct:group:g1' }) === true, '微信群可读自己的小抄');
    ok(sessionNoteReadable({ principal: { id: 'wechat' }, key: 'wechat:acct:group:g1', targetKey: 'wechat:acct:private:alice' }) === false, '微信群不可读微信私聊小抄');
    ok(sessionNoteReadable({ reader: 'main', key: '', targetKey: 'private:2', mode: 'on-demand' }) === true, '主循环可按需跨 key 读小抄');
    ok(sessionNoteReadable({ reader: 'main', key: '', targetKey: 'private:2', mode: 'default' }) === false, '主循环默认不自动带别处小抄');
    ok(sessionNoteReadable({ reader: 'owner-qq-private', key: '', targetKey: 'group:1', mode: 'default' }) === false, '主人 QQ 私聊默认不能读别处小抄');
  }

  // ── 8. 真空扫描函数自身 ───────────────────────────────────────────────
  ok(hasVacuumSecret('token=sk-vacuumvacuumvacuum123456') === true, '密钥扫描命中');
  ok(hasVacuumSecret('今天天气很好，看了会儿海') === false, '正常正文不误伤');

  console.log(`✅ test-memory-boundary 通过（${passed} 项断言）`);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
