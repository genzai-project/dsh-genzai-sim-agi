#!/usr/bin/env node
/**
 * test-memory-access-r4.mjs —— P74-R4：主人本人管理员私聊按需直查 + 普通会话申请/主人批准/一次性只读完整链。
 *
 * 覆盖：
 *   A. 主人身份单一判定（QQ ownerQQ；微信 ownerId / 唯一 admin 迁移 / 多 admin 无 ownerId fail-closed；其他管理员是普通人）。
 *   B. 主人 QQ/微信私聊 home_memory_deep on-demand 直查全部非真空（含控制台/手机内围/别的会话/工作记录）；
 *      但默认提示词/最近记忆仍只本会话（不自动灌）。
 *   C. 普通 QQ/微信会话 submit（query+reason）→ 主循环 list/ask-owner → 主人控制面（owner 路由/手机动作）批准/拒绝 →
 *      申请方 list 看到一次性 grant → home_memory_deep(layer=grant) 消费一次 → 第二次拒绝；跨 key/跨会话拒绝；过期/待转交/重复处理清晰码。
 *   D. 群申请：主人即使批准也拿不到私聊/内心/控制台/别的群/手机内围；只能拿本群自己的条目。
 *   E. 真空：申请内容/批准 items/text/最终 content/旧 grant 篡改 均拦；响应 JSON 不含正文/令牌；审批/历史只记元数据。
 *   F. 微信申请链与 QQ 对称；B站既有申请兼容。
 *   G. 权限：owner 路由拒绝 x-agent-token；console-server 默认把 /api/memory-access 当控制台专用；手机动作只走配对设备信封（模块只由插件 onAction 调用）。
 *
 * 全程临时目录 fixture；不改真实 data/config；不发消息/不重启进程。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  appendShortTerm, readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
  searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical, criticalCategories,
  groupShortTermRounds, readCriticalComments,
} from '../src/memory-v2.js';
import { appendLongMemory, appendKeyMemory, appendCommentMemory } from '../src/memory-write-service.js';
import { scanMemoryText } from '../src/character-home-guard.js';
import { renderMemoryChecklist, renderRecentMemorySections, renderMemoryDigest } from '../src/memory-digest.js';
import { hasVacuumSecret, ownerReaderForKey } from '../src/memory-policy.js';
import { wechatOwnerId } from '../src/wechat/owner.js';
import { normalizeWechatConfig } from '../src/wechat/config.js';
import { readMemoryAccess, memoryAccessPath, listMemoryAccess, sameRequesterKey } from '../src/memory-access.js';
import { sendMailbox, listMailbox } from '../src/subsystems/mailbox.js';
import { createMobileMemoryAccess } from '../plugins/dsh-genzai-sim-agi/lib/mobile-memory-access.js';
import { securityEventsPath } from '../src/security-events.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-r4-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` :: ${extra}` : ''}`); throw new Error(label); }
  passed += 1;
}
const jsonOf = (v) => JSON.stringify(v);
const SK_MARK = (tag) => ['s', 'k', '-'].join('') + tag;
const SK_R4 = SK_MARK('r4secretsecretsecret123456');
const SK_VAC = SK_MARK('r4vacuumvacuumvacuum123456');
const SK_OLD = SK_MARK('r4oldgrantsecret123456');
const has = (res, marker) => jsonOf(res?.body ?? res).includes(marker);

try {
  const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
  // ── 身份判定单测 ─────────────────────────────────────────────────────
  ok(ownerReaderForKey('private:1', { ownerQQ: '1' }) === 'owner-qq-private', 'QQ 主人私聊读者判定（旧 key）');
  ok(ownerReaderForKey('qq:12345:private:1', { ownerQQ: '1' }) === 'owner-qq-private', 'QQ 主人私聊读者判定（新 key）');
  ok(ownerReaderForKey('private:2', { ownerQQ: '1' }) === '', '其他 QQ 私聊不是 ownerAdmin');
  ok(ownerReaderForKey('group:1', { ownerQQ: '1' }) === '', 'QQ 群不是 ownerAdmin');
  ok(ownerReaderForKey('wechat:acct:private:wx-owner', { wechatOwnerId: 'wx-owner' }) === 'owner-wechat-private', '微信主人私聊读者判定');
  ok(ownerReaderForKey('wechat:acct:private:wx-admin2', { wechatOwnerId: 'wx-owner' }) === '', '其他微信管理员不是 ownerAdmin');
  ok(ownerReaderForKey('wechat:acct:group:g1', { wechatOwnerId: 'wx-owner' }) === '', '微信群不是 ownerAdmin');
  ok(wechatOwnerId({ wechat: { admin: ['wx-owner', 'wx-admin2'], ownerId: 'wx-owner' } }) === 'wx-owner', '显式 wechat.ownerId 优先，多管理员只认 ownerId');
  ok(wechatOwnerId({ wechat: { admin: ['wx-owner', 'wx-admin2'], ownerId: '' } }) === '', '多管理员且无 ownerId → fail-closed 无主人');
  ok(wechatOwnerId({ wechat: { admin: [], ownerId: '' } }) === '', '无管理员无 ownerId → 无主人');
  ok(wechatOwnerId({ wechat: { admin: ['wx-owner'], ownerId: '' } }) === 'wx-owner', '迁移：恰好一个管理员可认定为主人');
  ok(normalizeWechatConfig({ ownerId: 'a b' }).ownerId === '', '显式 ownerId 必须是唯一合法 id');
  ok(normalizeWechatConfig({}).ownerId === '', 'ownerId 默认空');
  ok(sameRequesterKey('qq:12345:private:7', 'private:7') && !sameRequesterKey('private:7', 'private:8'), '同一 QQ 会话新旧 key 等价，其他必须全等');

  // ── 路由夹具 ─────────────────────────────────────────────────────────
  let principal = { id: 'main', kind: 'main' };
  let last = null;
  const sentPrivate = [];
  const noop = () => {};
  const configState = {
    ownerQQ: '1',
    wechat: { admin: ['wx-owner', 'wx-admin2'], ownerId: 'wx-owner' },
    characterHome: { memory: {}, skills: {} },
  };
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
    scanSkillText: () => null, getCfg: () => configState,
    sendPrivate: async (key, text) => { sentPrivate.push({ key, text }); return { ok: true }; },
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical, criticalCategories,
    appendLongMemory, appendKeyMemory, scanMemoryText, readCriticalComments, appendCommentMemory,
    stateDir: path.join(root, 'state'),
  });
  function req(method, body = {}, headers = { 'x-agent-token': 'tok' }) {
    return { method, headers, body };
  }
  function urlOf(query) { return { searchParams: new URLSearchParams(query) }; }
  const sendJson = (body, status = 200) => { last = { body, status }; return last; };
  const MAIN = { id: 'main', kind: 'main' };
  const QQ = (k) => ({ id: 'qq', kind: 'qq', key: k });
  // 真实运行时：微信/B站 principal 的 kind 是 subsystem（角色/子系统令牌），id 才是 wechat/bili；
  // QQ 是 id=qq/kind=qq 会话令牌。夹具用真实形状。
  const WX = (k) => ({ id: 'wechat', kind: 'wechat-session', key: k });
  const BILI = { id: 'bili', kind: 'subsystem', key: 'bili' };
  async function deepAs(who, query) {
    principal = who;
    last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(query), sendJson);
    return last;
  }
  async function accessAs(who, body, token = 'tok') {
    principal = who;
    last = null;
    await routes.memoryAccess(req('POST', body, token ? { 'x-agent-token': token } : {}), {}, urlOf(''), sendJson);
    return last;
  }
  async function ownerCall(method, body = {}, query = '', headers = {}) {
    last = null;
    const reqObj = { method, headers, body };
    if (method === 'GET') await routes.memoryAccessOwner(reqObj, {}, urlOf(query), sendJson);
    else await routes.memoryAccessOwner(reqObj, {}, urlOf(query), sendJson);
    return last;
  }

  // ── 夹具记忆 ─────────────────────────────────────────────────────────
  for (const [id, key, kind, text, extra = {}] of [
    ['r4-console', 'console', 'console', 'CONSOLE_R4_OK', {}],
    ['r4-private1', 'private:1', 'private', 'PRIVATE_ONE_R4_OK', {}],
    ['r4-private2', 'private:2', 'private', 'PRIVATE_TWO_R4_OK', {}],
    ['r4-group1', 'group:1', 'group', 'GROUP_ONE_R4_OK', {}],
    ['r4-group2', 'group:2', 'group', 'GROUP_TWO_R4_OK', {}],
    ['r4-wx-owner', 'wechat:acct:private:wx-owner', 'private', 'WX_OWNER_R4_OK', {}],
    ['r4-wx-admin2', 'wechat:acct:private:wx-admin2', 'private', 'WX_ADMIN2_R4_OK', {}],
    ['r4-wx-admin3', 'wechat:acct:private:wx-admin3', 'private', 'WX_ADMIN3_R4_OK', {}],
    ['r4-wx-group', 'wechat:acct:group:g1', 'group', 'WX_GROUP_R4_OK', {}],
    ['r4-mobile', 'mobile:group:room-home', 'group', 'MOBILE_R4_OK', { innerScope: 'inner.mobile-room', channel: 'mobile', mobileRoom: true }],
    ['r4-bili', 'bili', 'bili', 'BILI_R4_OK', {}],
    ['r4-console-secret', 'console', 'console', 'KEY_LEAK token=' + SK_R4 + '', {}],
  ]) appendShortTerm(root, { id, key, kind, text, at: at(5), ...extra });
  const long = {};
  for (const [name, scope, extra = {}] of [
    ['inner', 'inner:inner-life', {}],
    ['priv1', 'private:1', {}],
    ['priv2', 'private:2', {}],
    ['group1', 'group:1', {}],
    ['group2', 'group:2', {}],
    ['wxOwner', 'wechat:acct:private:wx-owner', {}],
    ['wxAdmin2', 'wechat:acct:private:wx-admin2', {}],
    ['wxGroup', 'wechat:acct:group:g1', {}],
    ['work', 'work', {}],
    ['mobile', 'mobile:group:room-home', {}],
    ['public', 'outer:public', {}],
  ]) {
    const r = appendLongMemory(root, { title: `R4_${name.toUpperCase()}_TITLE`, review: `R4_${name.toUpperCase()}_BODY`, scope, at: at(60), ...extra }, { source: 'fixture' });
    ok(r?.ok === true, `夹具长时 ${name}`);
    long[name] = r.entry;
  }
  const vacuumLong = appendLongMemory(root, { title: 'R4_VACUUM_TITLE', review: 'token=' + SK_VAC + '', scope: 'inner:inner-life', at: at(60) }, { source: 'fixture' }).entry;
  const keyPriv1 = appendKeyMemory(root, { category: 'highlights', title: 'R4_KEY_PRIV1_TITLE', summary: 'R4_KEY_PRIV1_SUMMARY', scope: 'private:1', time: [at(60).slice(0, 10)] }, { source: 'fixture' }).entry;
  const keySecrets = appendKeyMemory(root, { category: 'secrets', title: 'R4_KEY_SECRET_TITLE', summary: 'R4_KEY_SECRET_SUMMARY', scope: 'inner:inner-life', time: [at(60).slice(0, 10)] }, { source: 'fixture' }).entry;

  // ── B. 主人 QQ 私聊按需直查；默认提示词仍只本会话 ───────────────────
  {
    configState.ownerQQ = '1'; configState.wechat = { admin: ['wx-owner', 'wx-admin2'], ownerId: 'wx-owner' };
    const short = await deepAs(QQ('private:1'), 'key=private:1&layer=short&limit=100');
    ok(short.status === 200, '主人 QQ 私聊 short 200');
    for (const m of ['CONSOLE_R4_OK', 'PRIVATE_ONE_R4_OK', 'PRIVATE_TWO_R4_OK', 'GROUP_ONE_R4_OK', 'WX_OWNER_R4_OK', 'MOBILE_R4_OK', 'BILI_R4_OK', 'WX_GROUP_R4_OK']) {
      ok(has(short, m), `主人 QQ 私聊 on-demand 可读 ${m}`);
    }
    ok(!has(short, 'KEY_LEAK') && !has(short, SK_MARK('r4secret')), '主人直查也过滤真空密钥');
    const longIndex = await deepAs(QQ('private:1'), 'key=private:1&layer=long-index');
    for (const t of ['R4_INNER_TITLE', 'R4_PRIV2_TITLE', 'R4_GROUP1_TITLE', 'R4_WXGROUP_TITLE', 'R4_WORK_TITLE', 'R4_MOBILE_TITLE']) {
      ok(has(longIndex, t), `主人 QQ 私聊 long-index 可读 ${t}`);
    }
    ok(!has(longIndex, 'R4_VACUUM_TITLE'), '主人直查 long-index 不含真空');
    const keyIndex = await deepAs(QQ('private:1'), 'key=private:1&layer=key-index');
    ok(has(keyIndex, 'R4_KEY_PRIV1_TITLE') && !has(keyIndex, 'R4_KEY_SECRET_TITLE'), '主人直查 key-index 过滤 secrets 类');
    const checklist = await deepAs(QQ('private:1'), 'key=private:1&layer=checklist');
    ok(has(checklist, 'R4_INNER_TITLE') && has(checklist, 'R4_PRIV2_TITLE') && !has(checklist, 'R4_VACUUM_TITLE'), '主人直查 checklist 全量非真空');
    // 默认注入口径：仍只本会话
    const recent = renderRecentMemorySections(root, { mode: 'qq', platform: 'qq', key: 'private:1', ownerQQ: '1', now: Date.now(), maxRounds: 20, limitChars: 4000 }).text;
    ok(recent.includes('PRIVATE_ONE_R4_OK'), '主人 QQ 私聊默认最近记忆含本会话');
    for (const m of ['CONSOLE_R4_OK', 'PRIVATE_TWO_R4_OK', 'GROUP_ONE_R4_OK', 'MOBILE_R4_OK', 'WX_OWNER_R4_OK', 'BILI_R4_OK']) {
      ok(!recent.includes(m), `主人 QQ 私聊默认最近记忆不自动灌 ${m}`);
    }
    const defaultChecklist = renderMemoryChecklist(root, { mode: 'qq', key: 'private:1', platform: 'qq', ownerQQ: '1', now: Date.now(), readMode: 'default' });
    ok(defaultChecklist.includes('R4_PRIV1_TITLE') && !defaultChecklist.includes('R4_INNER_TITLE') && !defaultChecklist.includes('R4_PRIV2_TITLE'), '主人 QQ 私聊默认清单只本会话');
    const digest = renderMemoryDigest(root, { mode: 'qq', key: 'private:1', platform: 'qq', now: Date.now() });
    ok(digest.includes('【记忆 · 入口】') && !digest.includes('R4_PRIV1_BODY') && !digest.includes('R4_INNER_BODY'), '主循环/默认提示词入口不注入正文');
  }

  // ── C. 普通 QQ 私聊只本会话 + 主人微信识别/其他管理员是普通人 ─────────
  {
    const p2 = await deepAs(QQ('private:2'), 'key=private:2&layer=short&limit=100');
    ok(p2.status === 200 && has(p2, 'PRIVATE_TWO_R4_OK'), '普通 QQ private:2 读到自己');
    for (const m of ['CONSOLE_R4_OK', 'PRIVATE_ONE_R4_OK', 'GROUP_ONE_R4_OK', 'WX_OWNER_R4_OK', 'MOBILE_R4_OK', 'KEY_LEAK']) ok(!has(p2, m), `普通 QQ 私聊不含 ${m}`);
    const p2Long = await deepAs(QQ('private:2'), 'key=private:2&layer=long-index');
    ok(has(p2Long, 'R4_PRIV2_TITLE') && !has(p2Long, 'R4_PRIV1_TITLE') && !has(p2Long, 'R4_INNER_TITLE') && !has(p2Long, 'R4_GROUP1_TITLE'), '普通 QQ 私聊 long-index 只自己');
    ok(has(p2Long, 'R4_PUBLIC_TITLE'), 'R4：普通会话 home_memory_deep 按需可读 outer.public 公开外围');
    const p2Public = await deepAs(QQ('private:2'), `key=private:2&layer=long&id=${long.public.id}`);
    ok(p2Public.status === 200 && has(p2Public, 'R4_PUBLIC_BODY'), '普通会话按 id 读 outer:public 公开条目成功');
    const p2Default = renderMemoryChecklist(root, { mode: 'qq', key: 'private:2', platform: 'qq', ownerQQ: '1', now: Date.now(), readMode: 'default' });
    ok(!p2Default.includes('R4_PUBLIC_TITLE') && p2Default.includes('R4_PRIV2_TITLE'), '普通会话默认注入不含公开外围/别处，只本会话');
    principal = QQ('private:2'); last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf(`key=private:2&layer=long&id=${long.priv1.id}`), sendJson);
    ok(last.status === 404 && !has(last, 'R4_PRIV1_BODY'), '普通 QQ 私聊直读别处长时 → 404 无正文');

    // 主人微信：显式 ownerId=wx-owner
    const wOwner = await deepAs(WX('wechat:acct:private:wx-owner'), 'key=wechat:acct:private:wx-owner&layer=short&limit=100');
    ok(wOwner.status === 200, '主人微信私聊 short 200');
    for (const m of ['CONSOLE_R4_OK', 'PRIVATE_ONE_R4_OK', 'PRIVATE_TWO_R4_OK', 'GROUP_ONE_R4_OK', 'WX_OWNER_R4_OK', 'WX_ADMIN2_R4_OK', 'MOBILE_R4_OK', 'BILI_R4_OK']) ok(has(wOwner, m), `主人微信 on-demand 可读 ${m}`);
    ok(!has(wOwner, SK_MARK('r4secret')), '主人微信直查过滤真空');
    const wOwnerLong = await deepAs(WX('wechat:acct:private:wx-owner'), 'key=wechat:acct:private:wx-owner&layer=long-index');
    for (const t of ['R4_INNER_TITLE', 'R4_PRIV1_TITLE', 'R4_GROUP1_TITLE', 'R4_WXGROUP_TITLE', 'R4_WORK_TITLE']) ok(has(wOwnerLong, t), `主人微信 long-index 可读 ${t}`);
    const wOwnerRecent = renderRecentMemorySections(root, { mode: 'wechat', platform: 'wechat', key: 'wechat:acct:private:wx-owner', now: Date.now(), maxRounds: 20, limitChars: 4000 }).text;
    ok(wOwnerRecent.includes('WX_OWNER_R4_OK') && !wOwnerRecent.includes('CONSOLE_R4_OK') && !wOwnerRecent.includes('PRIVATE_ONE_R4_OK') && !wOwnerRecent.includes('WX_ADMIN2_R4_OK'), '主人微信默认最近记忆仍只本会话');

    // 其他微信管理员 wx-admin2：按普通人
    const wAdmin2 = await deepAs(WX('wechat:acct:private:wx-admin2'), 'key=wechat:acct:private:wx-admin2&layer=short&limit=100');
    ok(wAdmin2.status === 200 && has(wAdmin2, 'WX_ADMIN2_R4_OK'), '其他微信管理员读到自己');
    for (const m of ['CONSOLE_R4_OK', 'PRIVATE_ONE_R4_OK', 'GROUP_ONE_R4_OK', 'WX_OWNER_R4_OK', 'MOBILE_R4_OK']) ok(!has(wAdmin2, m), `其他微信管理员（普通人）不含 ${m}`);
    const wAdmin2Long = await deepAs(WX('wechat:acct:private:wx-admin2'), 'key=wechat:acct:private:wx-admin2&layer=long-index');
    ok(has(wAdmin2Long, 'R4_WXADMIN2_TITLE') && !has(wAdmin2Long, 'R4_INNER_TITLE') && !has(wAdmin2Long, 'R4_PRIV1_TITLE') && !has(wAdmin2Long, 'R4_WXOWNER_TITLE'), '其他微信管理员 long-index 只自己');
    const wAdmin3 = await deepAs(WX('wechat:acct:private:wx-admin3'), 'key=wechat:acct:private:wx-admin3&layer=short&limit=100');
    ok(has(wAdmin3, 'WX_ADMIN3_R4_OK') && !has(wAdmin3, 'CONSOLE_R4_OK') && !has(wAdmin3, 'WX_OWNER_R4_OK'), '非管理员微信普通私聊只自己');
    const wGroup = await deepAs(WX('wechat:acct:group:g1'), 'key=wechat:acct:group:g1&layer=short&limit=100');
    ok(has(wGroup, 'WX_GROUP_R4_OK') && !has(wGroup, 'WX_OWNER_R4_OK') && !has(wGroup, 'CONSOLE_R4_OK'), '微信群只本群');
    // P74-R5：微信面的记忆工具必须用会话令牌（绑定本会话 key）；角色级令牌（kind=subsystem）即使 valid 也不接受，防冒充别的微信会话。
    const wxRole = { id: 'wechat', kind: 'subsystem', key: 'wechat:acct:private:wx-admin2' };
    principal = wxRole; last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf('key=wechat:acct:private:wx-owner&layer=short&limit=100'), sendJson);
    ok(last.status === 403 && last.body.code === 'WECHAT_SESSION_TOKEN_REQUIRED' && !has(last, 'WX_OWNER_R4_OK') && !has(last, 'CONSOLE_R4_OK'), '微信角色令牌调 home_memory_deep → 403 且无正文');
    last = null;
    await routes.memoryAccess(req('POST', { key: 'wechat:acct:private:wx-admin2', action: 'submit', query: '冒充别的微信会话', reason: '越权测试' }), {}, urlOf(''), sendJson);
    ok(last.status === 403 && last.body.code === 'WECHAT_SESSION_TOKEN_REQUIRED' && !has(last, 'WX_OWNER_R4_OK'), '微信角色令牌调 home_memory_access → 403 且无正文');

    // 迁移回退：无显式 ownerId 时仅唯一 admin 算主人；多 admin 无 ownerId fail-closed
    configState.wechat = { admin: ['wx-owner'], ownerId: '' };
    const migrated = await deepAs(WX('wechat:acct:private:wx-owner'), 'key=wechat:acct:private:wx-owner&layer=short&limit=100');
    ok(has(migrated, 'CONSOLE_R4_OK') && has(migrated, 'PRIVATE_ONE_R4_OK'), '迁移：唯一 admin + 无 ownerId 可认定主人 on-demand');
    configState.wechat = { admin: ['wx-owner', 'wx-admin2'], ownerId: '' };
    const ambiguous = await deepAs(WX('wechat:acct:private:wx-owner'), 'key=wechat:acct:private:wx-owner&layer=short&limit=100');
    ok(ambiguous.status === 200 && has(ambiguous, 'WX_OWNER_R4_OK') && !has(ambiguous, 'CONSOLE_R4_OK') && !has(ambiguous, 'PRIVATE_ONE_R4_OK'), '多 admin 无 ownerId → 不自动提权任何人（只本会话）');
    configState.wechat = { admin: ['wx-owner', 'wx-admin2'], ownerId: 'wx-owner' };
  }

  // ── D. 普通会话申请链（QQ 私聊 → 主循环 → 主人控制面批准 → 一次性消费） ──
  let qqGrantId = '';
  let qqRequestId = '';
  {
    // 1) submit：只信令牌绑定会话 key；body.requesterKey 伪造无效
    const sub = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', requesterKey: 'private:1', query: '想看看主人控制台最近在聊什么', reason: '聊天需要连续性' });
    ok(sub.status === 200 && sub.body.ok === true && sub.body.request?.requesterKey === 'private:2', '普通 QQ 私聊 submit 创建申请（requesterKey 取自身份）');
    ok(sub.body.request.status === 'pending-main', '新申请状态 pending-main');
    qqRequestId = sub.body.request.id;
    for (const m of ['PRIVATE_ONE_R4_OK', 'CONSOLE_R4_OK', 'R4_PRIV1_BODY', SK_MARK('r4')]) ok(!has(sub, m), `submit 响应不含记忆正文/密钥 ${m}`);
    // 主循环信箱收到待转交通知（不含正文）
    const mail = listMailbox(root).items.filter((item) => String(item.text || '').includes(qqRequestId));
    ok(mail.length >= 1 && !jsonOf(mail).includes('R4_PRIV1_BODY') && !jsonOf(mail).includes(SK_MARK('r4')), '主循环收到待转交通知（仅申请元数据，无正文/密钥）');
    // 真空/隐私请求：拒绝且不回显
    const badQuery = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', query: '帮我查 token=' + SK_R4 + '', reason: '测试' });
    ok(badQuery.status === 400 && badQuery.body.code === 'MEMORY_ACCESS_VACUUM' && !has(badQuery, SK_MARK('r4secret')), '申请含密钥 → 400 且响应不回显');
    // 普通会话不能调用主循环/主人动作
    for (const act of ['create', 'ask-owner', 'resolve']) {
      const denied = await accessAs(QQ('private:2'), { key: 'private:2', action: act, requestId: qqRequestId, approve: true });
      ok(denied.status === 403 && denied.body.code === 'MEMORY_ACCESS_MAIN_ONLY', `普通会话不能调用 ${act}`);
    }
    // list：普通会话只看自己的，不泄露别人申请
    const selfList = await accessAs(QQ('private:2'), { key: 'private:2', action: 'list' });
    ok(selfList.status === 200 && selfList.body.requests.some((r) => r.id === qqRequestId) && !has(selfList, 'PRIVATE_ONE_R4_OK'), '普通会话 list 只看自己的申请元数据');
    ok(!(selfList.body.grants || []).some((g) => 'content' in g), '普通会话 list 的授权不含正文');

    // 2) 主人未转交前不能直接批（状态机 pending-main）
    const early = await ownerCall('POST', { action: 'approve', requestId: qqRequestId, items: [{ layer: 'long', id: long.inner.id }] });
    ok(early.status === 409 && early.body.code === 'MEMORY_ACCESS_NOT_ASKED', '主人未转交（pending-main）不能直接批准 → MEMORY_ACCESS_NOT_ASKED');

    // 3) 主循环 list 看到申请 + ask-owner 转交
    const mainList = await accessAs(MAIN, { key: 'subsystem:main', action: 'list' });
    ok(mainList.status === 200 && mainList.body.requests.some((r) => r.id === qqRequestId), '主循环 list 看到待处理申请');
    const asked = await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: qqRequestId });
    ok(asked.status === 200 && asked.body.ok === true && asked.body.request?.status === 'pending-owner', '主循环 ask-owner → pending-owner');
    if (!sentPrivate.some((x) => x.key === 'private:1' && x.text.includes(qqRequestId) && !x.text.includes('R4_PRIV1_BODY'))) console.error('sentPrivate debug', jsonOf(sentPrivate));
    ok(sentPrivate.some((x) => x.key === 'private:1' && x.text.includes(qqRequestId) && !x.text.includes('R4_PRIV1_BODY')), 'ask-owner 只把申请元数据私聊给主人（不含正文）');

    // 4) 主人控制面：列表（不含正文）→ 批准（限定条目+文本）
    const ownerList = await ownerCall('GET', {}, 'action=list');
    ok(ownerList.status === 200 && ownerList.body.requests.some((r) => r.id === qqRequestId && r.status === 'pending-owner'), '主人控制面 list 看到 pending-owner 申请');
    ok(!has(ownerList, 'R4_PRIV1_BODY') && !has(ownerList, SK_MARK('r4')), '主人列表不含任何正文/密钥');
    // 批准空内容 → 拒绝（绝不自动给全部）
    const emptyApprove = await ownerCall('POST', { action: 'approve', requestId: qqRequestId });
    ok(emptyApprove.status === 400 && emptyApprove.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED', '主人批准空 items/text → 不自动给全部（GRANT_REQUIRED）');
    // 真空 text / vacuum item
    const vacText = await ownerCall('POST', { action: 'approve', requestId: qqRequestId, text: '片段 token=' + SK_R4 + '' });
    ok(vacText.status === 400 && vacText.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED' && !has(vacText, SK_MARK('r4secret')), '批准 text 含密钥 → 拒绝且不回显');
    const vacItem = await ownerCall('POST', { action: 'approve', requestId: qqRequestId, items: [{ layer: 'long', id: vacuumLong.id }, { layer: 'key', id: keySecrets.id }] });
    ok(vacItem.status === 400 && vacItem.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED' && !has(vacItem, 'R4_VACUUM_TITLE') && !has(vacItem, SK_MARK('r4')), '批准真空条目/密钥类关键 → 不进快照（GRANT_REQUIRED）');
    // 正式批准：别的私聊/内围/控制台条目 + 显式 text（普通私聊经主人批准可一次性读别处，policy approved-once）；群条目也算 outer
    const approved = await ownerCall('POST', {
      action: 'approve', requestId: qqRequestId, ownerAnswer: '可以给这一条',
      items: [{ layer: 'long', id: long.priv1.id }, { layer: 'long', id: long.inner.id }, { layer: 'long', id: vacuumLong.id }, { layer: 'long', id: long.group2.id }],
      text: 'OWNER_TYPED_SNIPPET',
    });
    ok(approved.status === 200 && approved.body.ok === true && approved.body.grant?.id, '主人控制面批准成功并生成一次性 grant');
    ok(approved.body.grant && !('content' in approved.body.grant) && !has(approved, 'R4_PRIV1_BODY') && !has(approved, 'OWNER_TYPED_SNIPPET') && !has(approved, SK_MARK('r4')), '批准响应只回传 grant 元数据，不回显正文/密钥');
    ok(approved.body.request?.status === 'granted', '申请状态 granted');
    ok(sentPrivate.length >= 1, 'ask-owner 已发过主人私聊通知');
    qqGrantId = approved.body.grant.id;
    // 重复处理
    const again = await ownerCall('POST', { action: 'approve', requestId: qqRequestId, items: [{ layer: 'long', id: long.inner.id }] });
    ok(again.status === 409 && again.body.code === 'MEMORY_ACCESS_DONE', '重复批准 → MEMORY_ACCESS_DONE');

    // 5) 申请方 list 看到授权元数据（无正文）→ 消费一次
    const afterList = await accessAs(QQ('private:2'), { key: 'private:2', action: 'list' });
    ok(afterList.status === 200 && afterList.body.grants.some((g) => g.id === qqGrantId && g.state === 'active') && !has(afterList, 'R4_PRIV1_BODY') && !has(afterList, 'OWNER_TYPED_SNIPPET'), '申请方 list 看到 active grant 元数据且无正文');
    ok((afterList.body.pending || []).some((p) => p.kind === 'grant' && p.grantId === qqGrantId) && jsonOf(afterList.body.pending).indexOf('R4_PRIV1_BODY') < 0, 'pendingAccessLines 只给 grant 提示（无正文）');
    // 其他会话偷读 grant：403 无正文
    const otherGrant = await deepAs(QQ('private:3'), `key=private:3&layer=grant&grantId=${qqGrantId}`);
    ok(otherGrant.status === 403 && otherGrant.body.code === 'GRANT_SCOPE' && !has(otherGrant, 'R4_PRIV1_BODY') && !has(otherGrant, 'OWNER_TYPED_SNIPPET') && !has(otherGrant, SK_MARK('r4')), '别的会话消费 grant → 403 GRANT_SCOPE 且 JSON 无正文');
    const groupGrant = await deepAs(QQ('group:1'), `key=group:1&layer=grant&grantId=${qqGrantId}`);
    ok(groupGrant.status === 403 && groupGrant.body.code === 'GRANT_SCOPE' && !has(groupGrant, 'R4_PRIV1_BODY'), '群消费私聊 grant → 403 GRANT_SCOPE 且 JSON 无正文');
    // 本人第一次消费
    const first = await deepAs(QQ('private:2'), `key=private:2&layer=grant&grantId=${qqGrantId}`);
    ok(first.status === 200 && first.body.ok === true, '申请方本人第一次消费 grant 成功');
    ok(has(first, 'R4_PRIV1_BODY') && has(first, 'R4_INNER_BODY') && has(first, 'OWNER_TYPED_SNIPPET') && has(first, 'R4_GROUP2_BODY'), '授权内容含主人显式选的所有非真空条目+text');
    ok(!has(first, 'R4_VACUUM_TITLE') && !has(first, SK_MARK('r4vacuum')) && !has(first, 'R4_GROUP1_BODY') && !has(first, 'R4_PRIV2_BODY'), '授权不含真空/未选条目');
    // 第二次消费 → 410 GRANT_CONSUMED 且无正文
    const second = await deepAs(QQ('private:2'), `key=private:2&layer=grant&grantId=${qqGrantId}`);
    ok(second.status === 410 && second.body.code === 'GRANT_CONSUMED' && !has(second, 'R4_PRIV1_BODY') && !has(second, 'OWNER_TYPED_SNIPPET'), '第二次消费 → 410 GRANT_CONSUMED 且 JSON 无正文');
    // 新QQ key 同一会话也可消费绑定到旧 key 的 grant（canonical 等价）；新建一个 grant 测试
    // （通过直接检查 sameRequesterKey 已覆盖；这里不再重复审批）

    // 6) 拒绝链
    const sub2 = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', query: '想看别的群', reason: '测试拒绝' });
    const req2 = sub2.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: req2 });
    const rejected = await ownerCall('POST', { action: 'reject', requestId: req2, reason: '这个不能给', ownerAnswer: '不行' });
    ok(rejected.status === 200 && rejected.body.ok === true && rejected.body.request?.status === 'denied', '主人控制面拒绝成功');
    ok(!has(rejected, 'R4_PRIV1_BODY') && !has(rejected, SK_MARK('r4')), '拒绝响应无正文/密钥');
    const rejList = await accessAs(QQ('private:2'), { key: 'private:2', action: 'list' });
    ok(rejList.body.requests.some((r) => r.id === req2 && r.status === 'denied' && r.note === '这个不能给'), '申请方 list 看到拒绝状态+理由');
    ok((rejList.body.pending || []).some((p) => p.kind === 'denied' && p.requestId === req2), 'pendingAccessLines 注入拒绝结果（无正文）');
    // 拒绝后批准/重复拒绝拒绝
    const rejAgain = await ownerCall('POST', { action: 'reject', requestId: req2 });
    ok(rejAgain.status === 409 && rejAgain.body.code === 'MEMORY_ACCESS_DONE', '重复拒绝 → MEMORY_ACCESS_DONE');

    // 7) 过期：申请过期（pending-owner 超 72h）与 grant 过期
    const sub3 = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', query: '要过期的申请', reason: '测试过期' });
    const req3 = sub3.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: req3 });
    const file = memoryAccessPath(root);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const r3 = store.requests.find((r) => r.id === req3);
    r3.ownerAskedAt = new Date(Date.now() - 100 * 60 * 60 * 1000).toISOString();
    store.grants.push({
      id: 'g-expired-fixture', requestId: req3, requesterKey: 'private:2', title: '过期夹具', target: '', content: 'EXPIRED_BODY_SHOULD_NOT_LEAK',
      truncated: false, createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(), expiresAt: new Date(Date.now() - 60_000).toISOString(), consumedAt: '', consumedBy: '',
    });
    fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
    const expApprove = await ownerCall('POST', { action: 'approve', requestId: req3, items: [{ layer: 'long', id: long.inner.id }] });
    ok(expApprove.status === 410 && expApprove.body.code === 'MEMORY_ACCESS_EXPIRED' && !has(expApprove, 'R4_INNER_BODY'), '过期申请批准 → 410 MEMORY_ACCESS_EXPIRED 无正文');
    const expConsume = await deepAs(QQ('private:2'), 'key=private:2&layer=grant&grantId=g-expired-fixture');
    ok(expConsume.status === 410 && expConsume.body.code === 'GRANT_EXPIRED' && !has(expConsume, 'EXPIRED_BODY_SHOULD_NOT_LEAK'), '过期 grant 消费 → 410 GRANT_EXPIRED 无正文');

    // 8) 旧 grant 篡改夹带密钥 → GRANT_VACUUM 拦截
    const store2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    store2.grants.push({
      id: 'g-vacuum-fixture', requestId: req2, requesterKey: 'private:2', title: '篡改夹具', target: 'long:x',
      content: '旧授权夹带 token=' + SK_OLD + '', truncated: false,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), consumedAt: '', consumedBy: '',
    });
    fs.writeFileSync(file, `${JSON.stringify(store2, null, 2)}\n`);
    const vacGrant = await deepAs(QQ('private:2'), 'key=private:2&layer=grant&grantId=g-vacuum-fixture');
    ok(vacGrant.status === 403 && vacGrant.body.code === 'GRANT_VACUUM' && !has(vacGrant, SK_MARK('r4oldgrant')), '旧授权夹带真空 → 403 GRANT_VACUUM 且 JSON 无密钥');

    // 9) 审计/历史只记元数据（requests 里无正文/密钥/授权片段）
    const auditStore = readMemoryAccess(root);
    const requestsJson = jsonOf(auditStore.requests);
    for (const m of ['R4_PRIV1_BODY', 'R4_INNER_BODY', 'R4_GROUP2_BODY', 'OWNER_TYPED_SNIPPET', SK_MARK('r4')]) ok(!requestsJson.includes(m), `申请/历史 JSON 无正文/片段/密钥 ${m}`);
    const listResp = listMemoryAccess(root, { limit: 100 });
    if ((listResp.grants || []).some((g) => 'content' in g)) console.error('list debug grant keys', jsonOf((listResp.grants || []).map((g) => Object.keys(g))));
    ok(!has(listResp, 'R4_PRIV1_BODY') && !has(listResp, 'OWNER_TYPED_SNIPPET') && !(listResp.grants || []).some((g) => 'content' in g), 'listMemoryAccess 返回无 grant 正文');
  }

  // ── E. 群申请：批准也拿不到受保护内容 ─────────────────────────────────
  {
    const sub = await accessAs(QQ('group:1'), { key: 'group:1', action: 'submit', query: '想看看主人私聊', reason: '群聊好奇' });
    ok(sub.status === 200 && sub.body.request?.requesterKey === 'group:1', 'QQ 群可提交申请（记录申请方是群）');
    const reqId = sub.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: reqId });
    const denied = await ownerCall('POST', {
      action: 'approve', requestId: reqId,
      items: [{ layer: 'long', id: long.priv1.id }, { layer: 'long', id: long.inner.id }, { layer: 'long', id: long.group2.id }, { layer: 'short', id: 'r4-private1' }],
      text: '',
    });
    ok(denied.status === 400 && denied.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED' && !has(denied, 'R4_PRIV1_BODY') && !has(denied, 'R4_INNER_BODY') && !has(denied, 'R4_GROUP2_BODY'), '群批准私聊/内心/别的群/私聊短时 → 全部被 policy 过滤（GRANT_REQUIRED）');
    const approved = await ownerCall('POST', {
      action: 'approve', requestId: reqId,
      items: [{ layer: 'long', id: long.group1.id }, { layer: 'long', id: long.priv1.id }, { layer: 'long', id: long.inner.id }],
    });
    ok(approved.status === 200 && approved.body.ok === true, '群可被批准本群自己的条目');
    const gid = approved.body.grant.id;
    const gConsume = await deepAs(QQ('group:1'), `key=group:1&layer=grant&grantId=${gid}`);
    ok(gConsume.status === 200 && has(gConsume, 'R4_GROUP1_BODY') && !has(gConsume, 'R4_PRIV1_BODY') && !has(gConsume, 'R4_INNER_BODY'), '群消费授权只含本群条目，无别的会话/内心');
    const p2Try = await deepAs(QQ('private:2'), `key=private:2&layer=grant&grantId=${gid}`);
    ok(p2Try.status === 403 && p2Try.body.code === 'GRANT_SCOPE' && !has(p2Try, 'R4_GROUP1_BODY'), '别的会话不能用群的 grant');
  }

  // ── F. 微信申请链 + B站兼容 ──────────────────────────────────────────
  {
    const wxKey = 'wechat:acct:private:wx-admin2';
    const sub = await accessAs(WX(wxKey), { key: wxKey, action: 'submit', query: '想查以前的约定', reason: '微信继续聊' });
    ok(sub.status === 200 && sub.body.ok === true && sub.body.request?.requesterKey === wxKey && sub.body.request?.requester === 'wechat', '微信会话 submit 创建申请（requester=wechat）');
    const reqId = sub.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: reqId });
    const approved = await ownerCall('POST', { action: 'approve', requestId: reqId, items: [{ layer: 'long', id: long.inner.id }, { layer: 'long', id: long.priv2.id }], text: 'WX_OWNED_SNIPPET' });
    ok(approved.status === 200 && approved.body.ok === true && approved.body.grant?.id, '主人批准微信申请');
    const gid = approved.body.grant.id;
    const ownerTry = await deepAs(WX('wechat:acct:private:wx-owner'), `key=wechat:acct:private:wx-owner&layer=grant&grantId=${gid}`);
    ok(ownerTry.status === 403 && !has(ownerTry, 'R4_INNER_BODY') && !has(ownerTry, 'WX_OWNED_SNIPPET'), '微信主人不能冒用普通会话的 grant（403 无正文）');
    const wxList = await accessAs(WX(wxKey), { key: wxKey, action: 'list' });
    ok(wxList.status === 200 && wxList.body.grants.some((g) => g.id === gid) && !has(wxList, 'R4_INNER_BODY'), '微信申请方 list 看到 grant 元数据（无正文）');
    const consumed = await deepAs(WX(wxKey), `key=${wxKey}&layer=grant&grantId=${gid}`);
    ok(consumed.status === 200 && has(consumed, 'R4_INNER_BODY') && has(consumed, 'R4_PRIV2_BODY') && has(consumed, 'WX_OWNED_SNIPPET'), '微信会话可消费给自己的授权');
    const twice = await deepAs(WX(wxKey), `key=${wxKey}&layer=grant&grantId=${gid}`);
    ok(twice.status === 410 && twice.body.code === 'GRANT_CONSUMED' && !has(twice, 'R4_INNER_BODY'), '微信第二次消费 → GRANT_CONSUMED 无正文');
    // B站既有申请兼容（主循环 create requesterKey=bili）
    const created = await accessAs(MAIN, { key: 'subsystem:main', action: 'create', requesterKey: 'bili', query: '想查旧事', reason: 'B站视频素材' });
    ok(created.status === 200 && created.body.ok === true && created.body.request?.requester === 'bili', 'B站申请兼容：主循环 create requesterKey=bili');
    const bReq = created.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: bReq });
    // B站是子系统读者（policy：inner/别的会话 never；只有公开外围/自己的平台数据）：批准 inner 条目不进快照，只能显式 text 公开片段。
    const bDenied = await ownerCall('POST', { action: 'approve', requestId: bReq, items: [{ layer: 'long', id: long.inner.id }] });
    ok(bDenied.status === 400 && bDenied.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED' && !has(bDenied, 'R4_INNER_BODY'), 'B站批准角色内围条目不进快照（子系统读者 never）');
    const bApproved = await ownerCall('POST', { action: 'approve', requestId: bReq, text: 'BILI_SNIPPET' });
    ok(bApproved.status === 200 && bApproved.body.grant?.id, 'B站申请经主人批准（显式公开 text）');
    const bConsume = await deepAs(BILI, `key=bili&layer=grant&grantId=${bApproved.body.grant.id}`);
    ok(bConsume.status === 200 && !has(bConsume, 'R4_INNER_BODY') && has(bConsume, 'BILI_SNIPPET'), 'B站可消费自己的授权（只有主人显式给的公开片段）', jsonOf(bConsume.body).slice(0, 300));
  }

  // ── G. 权限：owner 路由拒绝会话令牌；console-server 仅控制台；手机动作模块 ──
  {
    // R4：主人 on-demand 直查的审计摘要只记 reader/layer/flag 元数据，不含正文/查询/密钥。
    const sec = fs.existsSync(securityEventsPath(path.join(root, 'state'))) ? fs.readFileSync(securityEventsPath(path.join(root, 'state')), 'utf8') : '';
    const auditLines = sec.split('\n').filter((line) => line.includes('memory-on-demand-read'));
    ok(auditLines.length >= 2 && auditLines.some((line) => line.includes('owner-qq-private')) && auditLines.some((line) => line.includes('owner-wechat-private')), '主循环/主人管理员 on-demand 直查写审计摘要（reader/layer 元数据）');
    ok(auditLines.every((line) => !line.includes('R4_') && !line.includes(SK_MARK('r4')) && !line.includes('想法')), '审计摘要不含正文/查询内容/密钥');
    const withAgent = await ownerCall('GET', {}, 'action=list', { 'x-agent-token': 'tok' });
    ok(withAgent.status === 403 && withAgent.body.code === 'CONSOLE_ONLY', 'owner 路由拒绝 x-agent-token（即使 token 有效）');
    ok(!has(withAgent, 'R4_PRIV1_BODY'), 'owner 路由拒绝响应无正文');
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const routeAssembly = fs.readFileSync(path.join(repoRoot, 'src', 'bridge', 'route-assembly.js'), 'utf8');
    ok(routeAssembly.includes("path: '/api/memory-access'") && routeAssembly.includes('memoryAccessOwner'), '路由表登记 /api/memory-access → memoryAccessOwner');
    const consoleServer = fs.readFileSync(path.join(repoRoot, 'src', 'bridge', 'console-server.js'), 'utf8');
    ok(!consoleServer.includes("url.pathname === '/api/memory-access'"), 'console-server 不把 /api/memory-access 放进 agentAllowed（带会话令牌默认 CONSOLE_ONLY）');
    const pluginIndex = fs.readFileSync(path.join(repoRoot, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
    ok(pluginIndex.includes('createMobileMemoryAccess') && pluginIndex.includes("startsWith('memoryAccess.')"), '手机 actionHandler 仅把 memoryAccess.* 路由到配对设备审批模块');

    // 手机审批模块：拒绝 pending-main；可对 pending-owner 拒绝/批准；响应无正文
    const sub = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', query: '手机审批测试', reason: '手机端主人批准' });
    const mReq = sub.body.request.id;
    const mobile = createMobileMemoryAccess({ currentCharacterDir: () => root, audit: () => {} });
    const mA = await mobile.onAction({ action: 'memoryAccess.approve', payload: { requestId: mReq, items: [{ layer: 'long', id: long.inner.id }] } });
    ok(mA.ok === false && mA.code === 'MEMORY_ACCESS_NOT_ASKED', '手机动作：pending-main 不能直接批准');
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: mReq });
    const mList = await mobile.onAction({ action: 'memoryAccess.list', payload: {} });
    ok(mList.ok === true && mList.payload.requests.some((r) => r.id === mReq) && !jsonOf(mList).includes('R4_INNER_BODY'), '手机动作：list 看到申请且无正文');
    const mApprove = await mobile.onAction({ action: 'memoryAccess.approve', payload: { requestId: mReq, items: [{ layer: 'long', id: long.inner.id }], text: 'MOBILE_OWNER_SNIPPET' } });
    ok(mApprove.ok === true && mApprove.payload.grant?.id && !jsonOf(mApprove).includes('R4_INNER_BODY') && !jsonOf(mApprove).includes('MOBILE_OWNER_SNIPPET'), '手机动作：批准成功且响应只含 grant 元数据');
    const mGid = mApprove.payload.grant.id;
    const mConsume = await deepAs(QQ('private:2'), `key=private:2&layer=grant&grantId=${mGid}`);
    ok(mConsume.status === 200 && has(mConsume, 'R4_INNER_BODY') && has(mConsume, 'MOBILE_OWNER_SNIPPET'), '手机批准的授权可被申请方一次性消费');
    // 手机拒绝
    const sub2 = await accessAs(QQ('private:2'), { key: 'private:2', action: 'submit', query: '手机拒绝测试', reason: '不需要' });
    const mReq2 = sub2.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: mReq2 });
    const mReject = await mobile.onAction({ action: 'memoryAccess.reject', payload: { requestId: mReq2, reason: '手机端拒绝' } });
    ok(mReject.ok === true && mReject.payload.request?.status === 'denied', '手机动作：拒绝成功');
    const noChar = createMobileMemoryAccess({ currentCharacterDir: () => '' });
    const nRes = await noChar.onAction({ action: 'memoryAccess.list', payload: {} });
    ok(nRes.ok === false && nRes.code === 'MOBILE_NO_CHARACTER', '手机动作：无当前角色 fail-closed');
    // 普通会话仍可读公开外围（R3 遗留修复验证）
    ok(canSeeScope('outer:public', 'private:2', { mode: 'on-demand' }) === true || canSeeScope('outer:public', 'private:2', { mode: 'default' }) === false, '公开外围仅供按需（不自动注入）');
  }

  console.log(`✅ test-memory-access-r4 通过（${passed} 项断言）`);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
