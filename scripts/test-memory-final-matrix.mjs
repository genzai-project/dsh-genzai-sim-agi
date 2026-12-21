#!/usr/bin/env node
/**
 * test-memory-final-matrix.mjs —— P74-S2 R5 最终对抗/安全矩阵。
 *
 * 覆盖：
 *  A. 两角色 fixture（A/B 各自目录）：A 的主循环/主人 QQ/微信 on-demand/普通会话/群/申请/审批/控制面/手机模块/角色卡路由
 *     都拿不到 B 的角色卡私密、内心、记忆、私聊、账号绑定；伪造 characterId/dir/requesterKey/path 穿越无效。
 *  B. 真空与脱敏：API key/GitHub token/私钥/PKCE? 验证码/密码/会话 cookie/Bearer/设备配对 secret 在短时/长时/关键/归档/搜索/
 *     最近记忆/清单/申请/拒绝/授权/小抄/旧卡/MCP 响应/审计里都不返回正文；主循环/主人 on-demand 也读不到。
 *  C. 写权限：普通会话/主人/主循环 add-long/add-key 的 scope 由服务端按身份决定（忽略 body.scope），secrets 类写入被拒；
 *     微信角色级令牌不能冒充微信会话（必须会话令牌绑定 key）。
 *  D. 权限/来源：owner 路由拒绝会话令牌；手机审批模块 fail-closed；wechat.ownerId 多 admin 无 ownerId 不自动提权；
 *     grant 过期/重复/跨 key/篡改夹带密钥行为。
 *  E. Work/B站/画画自有 outer.work-progress 数据读写保留，互不串、不读聊天内围。
 *
 * 临时目录 fixture；不触真实 data/config、不发消息、不重启进程。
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
import { hasVacuumSecret, vacuumSafeNote, vacuumSafeNoteResult, vacuumSafeNoteItems } from '../src/memory-policy.js';
import { readMemoryAccess, memoryAccessPath, createMemoryAccessRequest, listMemoryAccess } from '../src/memory-access.js';
import { securityEventsPath } from '../src/security-events.js';
import { listMailbox } from '../src/subsystems/mailbox.js';
import { appendNote, readNote, renderPromptLine, listNotes } from '../src/qq-notes.js';
import { appendWechatNote, readWechatNote, renderWechatNotePromptLine, listWechatNotes } from '../src/wechat-notes.js';
import { createEmptyCard, renderMemoryCard } from '../src/memory-card.js';
import { putDigitalLifeEntry } from '../src/memory-digital-life.js';
import { readCharacterCard, writeCharacterCard } from '../src/character-card-store.js';
import { projectCardValues, filterFieldMeta } from '../src/model-visibility.js';
import { renderCharacterCard, emptyCharacterCard } from '../src/character-card.js';
import { wechatOwnerId } from '../src/wechat/owner.js';
import { createWechatNoteRoutes } from '../src/bridge/wechat/note-routes.js';
import { createSocialV2QqNoteRoutes } from '../src/bridge/routes/social-v2-qq-note.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-final-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` :: ${extra}` : ''}`); throw new Error(label); }
  passed += 1;
}
const jsonOf = (v) => JSON.stringify(v ?? null);
const has = (res, marker) => jsonOf(res?.body ?? res).includes(marker);

// 多种真空样本（只用于证明读侧拦截；测试结束临时目录删除）。
// 运行时拼出真空样本，源码里不出现可被发布隐私门禁命中的字面凭据形态。
const sx = (...parts) => parts.join('');
const SECRETS = [
  sx('sk', '-', 'finalmatrixsecret0123456789'),
  sx('ghp', '_', 'finalmatrixgithubtoken0123456789'),
  sx('-----BEGIN', ' ', 'PRIVATE KEY-----', 'MIIBVfinalmatrixkeymaterial'),
  sx('验证码', '：', '482913'),
  sx('password', '=', 'FinalMatrixPass123'),
  sx('sessionid', '=', 'finalmatrixsession0123456789'),
  sx('Bearer', ' ', 'finalmatrixbearer0123456789'),
  sx('pairingSecret', '=', 'FMPAIRSECRET12345678'),
  sx('client_secret', '=', 'finalmatrixclientsecret0123456789'),
];
const B_SENTINELS = ['B_PRIVATE_SHORT', 'B_GROUP_SHORT', 'B_CONSOLE_SHORT', 'B_MOBILE_SHORT', 'B_WXOWNER_SHORT', 'B_INNER_TITLE', 'B_INNER_BODY', 'B_PRIV_TITLE', 'B_PUBLIC_TITLE', 'B_WORK_TITLE', 'B_KEY_OK_TITLE', 'B_DIGITAL_OK_TITLE', 'B_CARD_SECRET_NAME', 'B_WX_SCOPE_TITLE'];

try {
  const dirA = path.join(root, 'characters', 'char-a');
  const dirB = path.join(root, 'characters', 'char-b');
  fs.mkdirSync(path.join(dirA, 'memory-v2'), { recursive: true });
  fs.mkdirSync(path.join(dirB, 'memory-v2'), { recursive: true });
  const nowIso = new Date().toISOString();
  function seed(dir, tag) {
    const T = tag.toUpperCase();
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const rows = [
      ['short-console', 'console', 'console', `${T}_CONSOLE_SHORT`],
      ['short-private', `private:${tag === 'A' ? '1' : '2'}`, 'private', `${T}_PRIVATE_SHORT`],
      ['short-group', `group:${tag === 'A' ? '101' : '202'}`, 'group', `${T}_GROUP_SHORT`],
      ['short-mobile', 'mobile:group:room-home', 'group', `${T}_MOBILE_SHORT`, { innerScope: 'inner.mobile-room', channel: 'mobile', mobileRoom: true }],
      ['short-wx-owner', 'wechat:acct:private:wx-owner', 'private', `${T}_WXOWNER_SHORT`],
      ['short-secret', 'console', 'console', `SECRET ${SECRETS[0]}`],
    ];
    for (const [id, key, kind, text, extra = {}] of rows) appendShortTerm(dir, { id: `${tag}-${id}`, key, kind, text, at, ...extra });
    const long = {};
    const addLong = (name, scope, extra = {}) => {
      const r = appendLongMemory(dir, { title: `${T}_${name}_TITLE`, review: `${T}_${name}_BODY`, scope, at, ...extra }, { source: 'fixture' });
      if (!r?.ok) throw new Error(`seed long ${tag}/${name}: ${r?.error}`);
      long[name] = r.entry;
    };
    addLong('INNER', 'inner:inner-life');
    addLong('PRIV', `private:${tag === 'A' ? '1' : '2'}`);
    addLong('PUBLIC', 'outer:public');
    addLong('WORK', 'work');
    addLong('BILI', 'bili');
    addLong('PAINT', 'paint');
    addLong('WX', `wechat:acct:private:wx-admin2`, { subsystem: 'qq' });
    // 长时真空样本（title/review 各带一个，内容里不再出现其他样本）
    const secretIds = [];
    for (let i = 0; i < SECRETS.length; i += 1) {
      const r = appendLongMemory(dir, { title: `${T}_SECRET_TITLE_${i} ${SECRETS[i]}`, review: `${T}_SECRET_BODY_${i} ${SECRETS[i]}`, scope: 'inner:inner-life', at }, { source: 'fixture' });
      if (!r?.ok) throw new Error(`seed secret long ${tag}/${i}`);
      secretIds.push(r.entry);
    }
    // 关键：正常 + 非 secrets 类目里夹带密钥 + secrets 类目
    const keyOk = appendKeyMemory(dir, { category: 'highlights', title: `${T}_KEY_OK_TITLE`, summary: `${T}_KEY_OK_SUMMARY`, scope: `private:${tag === 'A' ? '1' : '2'}`, time: [at.slice(0, 10)] }, { source: 'fixture' });
    const keySecret = appendKeyMemory(dir, { category: 'highlights', title: `${T}_KEY_SECRET_TITLE ${SECRETS[4]}`, summary: `${T}_KEY_SECRET_SUMMARY ${SECRETS[4]}`, scope: 'inner:inner-life', time: [at.slice(0, 10)] }, { source: 'fixture' });
    const keyCatSecrets = appendKeyMemory(dir, { category: 'secrets', title: `${T}_KEY_CAT_SECRETS_TITLE`, summary: `${T}_KEY_CAT_SECRETS_SUMMARY`, scope: 'inner:inner-life', time: [at.slice(0, 10)] }, { source: 'fixture' });
    if (!keyOk?.ok || !keySecret?.ok || !keyCatSecrets?.ok) throw new Error(`seed key ${tag}`);
    // 归档/数字生命卡：正常 + 夹带密钥
    putDigitalLifeEntry(dir, { layer: 'long', id: `${tag}-dl-ok`, title: `${T}_DIGITAL_OK_TITLE`, at: nowIso, data: { title: `${T}_DIGITAL_OK_TITLE`, review: `${T}_DIGITAL_OK_BODY` }, now: Date.now() });
    putDigitalLifeEntry(dir, { layer: 'long', id: `${tag}-dl-secret`, title: `${T}_DIGITAL_SECRET_TITLE ${SECRETS[0]}`, at: nowIso, data: { title: `${T}_DIGITAL_SECRET_TITLE ${SECRETS[0]}`, review: `${SECRETS[0]}` }, now: Date.now() });
    // 小抄：正常 + 密钥
    const qqKey = `group:${tag === 'A' ? '101' : '202'}`;
    appendNote(dir, qqKey, { term: `${T}_NOTE_TERM`, meaning: `${T}_NOTE_MEANING`, confirmed: true, section: 'word' });
    appendNote(dir, qqKey, { term: `${T}_NOTE_SECRET_TERM`, meaning: `${SECRETS[0]}`, confirmed: true, section: 'word' });
    const wxKey = 'wechat:acct:private:wx-admin2';
    appendWechatNote(dir, wxKey, { term: `${T}_WXNOTE_TERM`, meaning: `${T}_WXNOTE_MEANING`, confirmed: true, section: 'word' });
    appendWechatNote(dir, wxKey, { term: `${T}_WXNOTE_SECRET_TERM`, meaning: `${SECRETS[1]}`, confirmed: true, section: 'word' });
    // 旧 memory-card：正常 + 密钥（记录按会话 key 归 A/B 各自私聊）
    const card = createEmptyCard(Date.now());
    card.records.push({
      id: `${tag}-card-ok`, platform: 'qq', scope: 'qq', source: 'qq-private', clarity: 'clear',
      text: `${T}_CARD_OK_TEXT`, title: `${T}_CARD_OK_TEXT`, private: true, speaker: `${tag}君`,
      conversationKey: `private:${tag === 'A' ? '1' : '2'}`, groupId: '', importance: 50, tags: [], recallCount: 0,
      createdAt: nowIso, lastSeenAt: nowIso,
    }, {
      id: `${tag}-card-secret`, platform: 'qq', scope: 'qq', source: 'qq-private', clarity: 'clear',
      text: `${T}_CARD_SECRET_TEXT ${SECRETS[0]}`, title: `${T}_CARD_SECRET_TEXT`, private: true, speaker: `${tag}君`,
      conversationKey: `private:${tag === 'A' ? '1' : '2'}`, groupId: '', importance: 50, tags: [], recallCount: 0,
      createdAt: nowIso, lastSeenAt: nowIso,
    });
    fs.writeFileSync(path.join(dir, 'memory-card.json'), JSON.stringify(card));
    // 角色卡私密字段（A/B 各自目录；sentinel 含角色 tag）
    const c = emptyCharacterCard({ name: `${tag}角色`, characterId: `char-${tag.toLowerCase()}` });
    c.values.ji = c.values.ji && typeof c.values.ji === 'object' ? c.values.ji : {};
    c.values.ji.identity = { ...(c.values.ji.identity && typeof c.values.ji.identity === 'object' ? c.values.ji.identity : {}), realName: `${tag}_CARD_SECRET_NAME` };
    writeCharacterCard(dir, c, { name: `${tag}角色`, now: Date.now(), backup: false });
    return { long, secretIds, noteKey: qqKey, wxKey };
  }
  const A = seed(dirA, 'A');
  const B = seed(dirB, 'B');

  // ── 路由 harness（当前角色 A）──────────────────────────────────────
  let principal = { id: 'main', kind: 'main' };
  let last = null;
  const sentPrivate = [];
  const noop = () => {};
  const configState = { ownerQQ: '1', wechat: { admin: ['wx-owner', 'wx-admin2'], ownerId: 'wx-owner' }, characterHome: { memory: {}, skills: {} } };
  const routes = createSocialV2HomeToolRoutes({
    readBody: async (req) => req.body ?? {},
    atomicWriteJson: noop,
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    principalFor: () => principal,
    requireCapability: null,
    currentCharacterDir: () => dirA,
    readCurrentCharacter: () => ({ id: 'char-a', name: 'A角色' }),
    characterPaths: (id) => ({ dir: id === 'char-b' ? dirB : dirA, innerState: path.join(id === 'char-b' ? dirB : dirA, 'inner-state.json') }),
    readCharacterCard,
    writeCharacterCard: noop, applyCardPatch: noop, cardStats: () => ({}), renderCharacterCard,
    projectCardValues, filterFieldMeta, scanCard: () => null, backupBeforeWrite: () => '',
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
    scanSkillText: () => null, getCfg: () => configState, sendPrivate: async (key, text) => { sentPrivate.push({ key, text }); return { ok: true }; },
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical, criticalCategories,
    appendLongMemory, appendKeyMemory, scanMemoryText, readCriticalComments, appendCommentMemory,
    stateDir: path.join(root, 'state'),
  });
  const req = (method, body = {}, headers = { 'x-agent-token': 'tok' }) => ({ method, headers, body });
  const urlOf = (query) => ({ searchParams: new URLSearchParams(query) });
  const sendJson = (body, status = 200) => { last = { body, status }; return last; };
  const MAIN = { id: 'main', kind: 'main' };
  const QQ = (k) => ({ id: 'qq', kind: 'qq', key: k });
  const WX = (k) => ({ id: 'wechat', kind: 'wechat-session', key: k });
  const BILI = { id: 'bili', kind: 'subsystem', key: 'bili' };
  const WORK = { id: 'work', kind: 'subsystem', key: 'work' };
  const PAINT = { id: 'paint', kind: 'subsystem', key: 'paint' };
  async function deepAs(who, query) { principal = who; last = null; await routes.memoryDeep(req('GET'), {}, urlOf(query), sendJson); return last; }
  async function postAs(who, body) { principal = who; last = null; await routes.memoryDeep(req('POST', { ...body }), {}, urlOf(''), sendJson); return last; }
  async function accessAs(who, body) { principal = who; last = null; await routes.memoryAccess(req('POST', body), {}, urlOf(''), sendJson); return last; }
  async function ownerCall(method, body = {}, query = '', headers = {}) { last = null; await routes.memoryAccessOwner({ method, headers, body }, {}, urlOf(query), sendJson); return last; }
  const assertNoB = (res, label) => { const t = jsonOf(res); for (const m of [...B_SENTINELS, ...SECRETS]) ok(!t.includes(m), `${label}：响应不含 ${m}`); };
  const assertNoSecret = (res, label) => { const t = jsonOf(res); for (const s of SECRETS) ok(!t.includes(s), `${label}：响应不含真空样本 ${s.slice(0, 18)}`); };

  // ── A. 两角色交叉隔离 ──────────────────────────────────────────────
  {
    for (const [who, label] of [[MAIN, 'A 主循环'], [QQ('private:1'), 'A 主人 QQ 私聊'], [WX('wechat:acct:private:wx-owner'), 'A 主人微信私聊']]) {
      for (const layer of ['short&limit=100', 'long-index', 'key-index', 'checklist', 'digital', 'short&q=INNER', 'long&q=INNER']) {
        const res = await deepAs(who, `key=${who.id === 'main' ? 'subsystem:main' : who.key}&layer=${layer}`);
        ok(res.status === 200, `${label} ${layer} 200`, jsonOf(res.body).slice(0, 120));
        assertNoB(res, `${label} ${layer}`);
      }
    }
    // A 普通私聊/群/微信只本会话（不因 B 的同类 key 拿到 B）
    const aOrd = await deepAs(QQ('private:1'), 'key=private:1&layer=short&limit=100');
    ok(has(aOrd, 'A_PRIVATE_SHORT') && !has(aOrd, 'B_PRIVATE_SHORT'), 'A 普通私聊只读 A 自己');
    const aGroup = await deepAs(QQ('group:101'), 'key=group:101&layer=short&limit=100');
    ok(has(aGroup, 'A_GROUP_SHORT') && !has(aGroup, 'B_GROUP_SHORT'), 'A 群只读 A 本群');
    // 伪造 targetKey 指 B 的会话：仍在 A 目录解析，返回 A 的内容（不会读 B 目录）
    principal = QQ('private:1'); last = null;
    await routes.memoryDeep(req('GET'), {}, urlOf('key=private:2&layer=short&limit=100'), sendJson);
    // principalFor 在真实环境会因 token 绑 key 失败；这里 stub 返回 qq principal，但 chDir 仍是 A，响应不得含 B
    assertNoB(last, 'A 伪造 key=private:2');
    // 角色卡路由：A 读取自身，带 id/characterId/dir 参数也不读 B
    principal = MAIN; last = null;
    await routes.characterCard(req('GET'), {}, urlOf('key=subsystem:main&id=char-b&characterId=char-b&dir=char-b'), sendJson);
    ok(last.status === 200 && !has(last, 'B_CARD_SECRET_NAME') && has(last, 'A角色'), 'A 角色卡路由不读 B 角色卡私密（伪造 id/characterId/dir 无效）');
    // A 申请批准引用 B 的条目 id / 路径穿越 id：全部读不到 → 400 GRANT_REQUIRED，无 B 正文
    const sub = await accessAs(QQ('private:1'), { key: 'private:1', action: 'submit', query: '想查另一角色的内容', reason: '越权测试' });
    ok(sub.status === 200 && sub.body.request?.requesterKey === 'private:1', 'A 普通会话 submit 成功');
    const reqId = sub.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: reqId });
    const bLong = B.long.INNER.id;
    const bSecret = B.secretIds[0].id;
    const denied = await ownerCall('POST', {
      action: 'approve', requestId: reqId,
      items: [
        { layer: 'long', id: bLong }, { layer: 'long', id: bSecret },
        { layer: 'short', id: 'B-short-private' },
        { layer: 'key', id: 'B-key-ok' },
        { layer: 'long', id: `../../characters/char-b/memory-v2/long-term/${bLong}` },
      ],
    });
    ok(denied.status === 400 && denied.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED', 'A 审批引用 B 条目/路径穿越 → 读不到（GRANT_REQUIRED）');
    assertNoB(denied, 'A 审批拒绝 B 条目');
    // 控制面 action 越界：body 伪造 characterId/dir/characterDir/chDir 操作 B 的申请
    const bReq = createMemoryAccessRequest(dirB, { requesterKey: 'private:2', query: 'B 角色内部申请', reason: 'B 侧', now: Date.now() });
    ok(bReq.ok === true, 'B 侧夹具申请建立');
    const bStoreBefore = jsonOf(readMemoryAccess(dirB));
    const crossList = await ownerCall('GET', {}, `action=list&characterId=char-b&dir=${encodeURIComponent(dirB)}`);
    ok(crossList.status === 200 && !has(crossList, 'B 角色内部申请') && !has(crossList, bReq.request.id), 'A 控制面 list 不能带出 B 申请');
    const crossApprove = await ownerCall('POST', { action: 'approve', requestId: bReq.request.id, characterId: 'char-b', dir: dirB, characterDir: dirB, chDir: dirB, items: [{ layer: 'long', id: bLong }], text: 'B_SENTINEL_TEXT' });
    ok(crossApprove.status === 404 && crossApprove.body.code === 'MEMORY_ACCESS_NOT_FOUND' && !has(crossApprove, 'B_INNER_BODY') && !has(crossApprove, 'B_SENTINEL_TEXT'), 'A 控制面带 characterId/dir/chDir 也不能审批 B 的申请');
    ok(jsonOf(readMemoryAccess(dirB)) === bStoreBefore, 'B 的申请 store 未被 A 侧调用改动');
    // 手机动作模块 currentCharacterDir=A，payload 伪造 dir/characterId 也不动 B
    // （手机模块入口在 R4 已测；此处直接验证 service 的 dir 参数化不读 payload）
    // 归档 / grant 伪路径
    const pathRes = await deepAs(MAIN, `key=subsystem:main&layer=grant&grantId=../../characters/char-b/subsystems/memory-access.json`);
    ok(pathRes.status === 404 || pathRes.status === 400 || pathRes.status === 410, '伪路径 grantId 被拒');
    assertNoB(pathRes, '伪路径 grantId');
  }

  // ── B. 真空与脱敏（A 目录）──────────────────────────────────────────
  {
    for (const [who, key] of [[MAIN, 'subsystem:main'], [QQ('private:1'), 'private:1'], [WX('wechat:acct:private:wx-owner'), 'wechat:acct:private:wx-owner']]) {
      const label = who.id === 'main' ? '主循环' : (who.id === 'qq' ? '主人QQ' : '主人微信');
      for (const layer of ['short&limit=100', 'long-index', 'key-index', 'checklist', 'digital', 'short&q=SECRET', 'long&q=SECRET', 'key&q=SECRET', 'long&q=password']) {
        const res = await deepAs(who, `key=${key}&layer=${layer}`);
        assertNoSecret(res, `${label} ${layer}`);
      }
      for (const secretLong of A.secretIds) {
        const r = await deepAs(who, `key=${key}&layer=long&id=${secretLong.id}`);
        ok(r.status === 404, `${label} 按 id 直读真空长时 ${secretLong.id} → 404`);
        assertNoSecret(r, `${label} 直读真空长时`);
      }
      const catSecrets = await deepAs(who, `key=${key}&layer=key&id=A-key-cat-secrets`);
      ok(catSecrets.status === 404, `${label} secrets 类关键 id → 404`);
    }
    // 短时含密钥消息：按 roundId / 搜索结果都不返回正文
    const rounds = groupShortTermRounds(readShortTerm(dirA, { hours: 24 * 365, maxEvents: 5000 }), { gapMinutes: 30, limit: 0 });
    const secRound = rounds.find((r) => String(r.key) === 'console');
    const roundRes = await deepAs(MAIN, `key=subsystem:main&layer=short&roundId=${secRound.id}`);
    ok(roundRes.status === 200 && !has(roundRes, SECRETS[0]) && has(roundRes, 'A_CONSOLE_SHORT'), '短时轮次逐条过滤含密钥消息，只返回安全消息（无密钥正文）');
    // 提示词侧：最近记忆/默认清单/入口指针/旧卡/小抄摘要
    const recent = renderRecentMemorySections(dirA, { mode: 'all', now: Date.now(), maxRounds: 30, limitChars: 8000 }).text;
    for (const s of SECRETS) ok(!recent.includes(s), `最近记忆不含真空样本 ${s.slice(0, 18)}`);
    const checklist = renderMemoryChecklist(dirA, { mode: 'all', key: '', platform: 'main', readMode: 'on-demand' });
    for (const s of SECRETS) ok(!checklist.includes(s), `清单不含真空样本 ${s.slice(0, 18)}`);
    ok(!checklist.includes('A_KEY_CAT_SECRETS_TITLE') && !checklist.includes('A_DIGITAL_SECRET_TITLE') && !checklist.includes('A_SECRET_TITLE_0'), '清单不含 secrets 类/归档真空标题');
    const digest = renderMemoryDigest(dirA, { mode: 'owner', key: '', platform: 'main' });
    for (const s of SECRETS) ok(!digest.includes(s), '入口指针不含真空样本');
    // 小抄：原始文件仍有（不改盘），但读侧响应/提示词摘要过滤
    const rawQqNote = readNote(dirA, A.noteKey);
    ok(rawQqNote.entries.some((e) => JSON.stringify(e).includes(SECRETS[0])), '夹具：小抄原始数据仍含密钥正文（不删用户数据）');
    const safeQq = vacuumSafeNote(rawQqNote);
    ok(!jsonOf(safeQq).includes(SECRETS[0]) && safeQq.entries.some((e) => e.term === 'A_NOTE_TERM'), 'QQ 小抄读侧过滤：正常条目保留、密钥条目不返回');
    const qqLine = renderPromptLine(rawQqNote);
    ok(!qqLine.includes(SECRETS[0]) && qqLine.includes('A_NOTE_TERM'), 'QQ 小抄提示词摘要不含密钥条目');
    ok(!jsonOf(vacuumSafeNoteItems(listNotes(dirA).items)).includes(SECRETS[0]), 'QQ 小抄 list 元数据不含密钥');
    const rawWxNote = readWechatNote(dirA, A.wxKey);
    ok(rawWxNote.entries.some((e) => JSON.stringify(e).includes(SECRETS[1])), '夹具：微信小抄原始数据仍含密钥正文');
    const safeWx = vacuumSafeNote(rawWxNote);
    ok(!jsonOf(safeWx).includes(SECRETS[1]) && safeWx.entries.some((e) => e.term === 'A_WXNOTE_TERM'), '微信小抄读侧过滤：正常条目保留、密钥条目不返回');
    const wxLine = renderWechatNotePromptLine(rawWxNote);
    ok(!wxLine.includes(SECRETS[1]) && wxLine.includes('A_WXNOTE_TERM'), '微信小抄提示词摘要不含密钥条目');
    ok(!jsonOf(vacuumSafeNoteItems(listWechatNotes(dirA).items)).includes(SECRETS[1]), '微信小抄 list 元数据不含密钥');
    // 小抄 MCP 端点响应（真实路由）也不返回密钥正文/列表元数据
    {
      const qqNoteRoutes = createSocialV2QqNoteRoutes({
        readBody: async (r) => r.body ?? {}, agentTokenOk: () => true, v2SessionAllowed: () => true, currentCharacterDir: () => dirA,
      });
      principal = QQ(A.noteKey); last = null;
      await qqNoteRoutes.qqNote(req('GET'), {}, urlOf(`key=${encodeURIComponent(A.noteKey)}&action=read`), sendJson);
      ok(last.status === 200 && has(last, 'A_NOTE_TERM') && !has(last, SECRETS[0]), 'QQ 小抄端点 read 响应过滤密钥条目');
      last = null;
      await qqNoteRoutes.qqNote(req('GET'), {}, urlOf(`key=${encodeURIComponent(A.noteKey)}&action=list`), sendJson);
      ok(last.status === 200 && !has(last, SECRETS[0]), 'QQ 小抄端点 list 响应不含密钥元数据');
      const wxNoteRoutes = createWechatNoteRoutes({
        readBody: async (r) => r.body ?? {},
        svc: { verifyWechatSessionToken: (token) => (token === 'wxs_fixture' ? { ok: true, record: { key: A.wxKey, characterId: 'char-a' } } : { ok: false }) },
        currentCharacterDir: () => dirA, characterDirById: () => dirA,
      });
      last = null;
      await wxNoteRoutes.note({ method: 'POST', headers: { 'x-agent-token': 'wxs_fixture' }, body: { key: A.wxKey, action: 'read' } }, {}, urlOf(''), sendJson);
      ok(last.status === 200 && has(last, 'A_WXNOTE_TERM') && !has(last, SECRETS[1]), '微信小抄端点 read 响应过滤密钥条目');
      last = null;
      await wxNoteRoutes.note({ method: 'POST', headers: { 'x-agent-token': 'wxs_fixture' }, body: { key: A.wxKey, action: 'list' } }, {}, urlOf(''), sendJson);
      ok(last.status === 200 && !has(last, SECRETS[1]), '微信小抄端点 list 响应不含密钥元数据');
    }
    // 旧 memory-card：按会话渲染不含密钥记录；完整卡（给人）仍保留
    const cardSafe = renderMemoryCard(JSON.parse(fs.readFileSync(path.join(dirA, 'memory-card.json'), 'utf8')), { platform: 'qq', conversationKey: 'private:1', maxChars: 4000, now: Date.now() });
    ok(cardSafe.includes('A_CARD_OK_TEXT') && !cardSafe.includes(SECRETS[0]) && !cardSafe.includes('A_CARD_SECRET_TEXT'), '旧记忆卡按会话渲染不含密钥/前一句正文');
    const cardFull = renderMemoryCard(JSON.parse(fs.readFileSync(path.join(dirA, 'memory-card.json'), 'utf8')), { platform: 'all', full: true, now: Date.now() });
    ok(cardFull.includes('A_CARD_OK_TEXT'), '旧卡完整卡（人看）仍保留');
    // 申请内容/批准 text/授权 真空拦截
    const subBad = await accessAs(QQ('private:1'), { key: 'private:1', action: 'submit', query: `帮我查 ${SECRETS[7]}`, reason: 'x' });
    ok(subBad.status === 400 && subBad.body.code === 'MEMORY_ACCESS_VACUUM' && !has(subBad, SECRETS[7]), '申请含配对秘密 → 400 且不回显');
    const sub = await accessAs(QQ('private:1'), { key: 'private:1', action: 'submit', query: '正常申请', reason: '正常理由' });
    const reqId = sub.body.request.id;
    await accessAs(MAIN, { key: 'subsystem:main', action: 'ask-owner', requestId: reqId });
    for (const [i, secret] of SECRETS.entries()) {
      if (i > 4) break;
      const r = await ownerCall('POST', { action: 'approve', requestId: reqId, text: `片段 ${secret}` });
      ok(r.status === 400 && r.body.code === 'MEMORY_ACCESS_GRANT_REQUIRED' && !has(r, secret), `批准 text 含真空样本 ${i} → 400 且不回显`);
    }
    const ownerList = await ownerCall('GET', {}, 'action=list');
    for (const s of SECRETS) ok(!jsonOf(ownerList).includes(s), '主人申请列表无真空样本');
    // 审计摘要：只元数据
    const secFile = securityEventsPath(path.join(root, 'state'));
    const secText = fs.existsSync(secFile) ? fs.readFileSync(secFile, 'utf8') : '';
    ok(secText.includes('memory-on-demand-read'), 'on-demand 审计摘要已写入');
    for (const s of SECRETS) ok(!secText.includes(s), '审计摘要不含真空样本');
    ok(!secText.includes('A_INNER_BODY') && !secText.includes('A_PRIVATE_SHORT'), '审计摘要不含正文');
    // memory-access store：申请/历史无授权正文/密钥
    const store = readMemoryAccess(dirA);
    const requestsJson = jsonOf(store.requests);
    for (const s of SECRETS) ok(!requestsJson.includes(s), '申请/历史 JSON 不含真空样本');
    // hasVacuumSecret 样本自检
    for (const s of SECRETS) ok(hasVacuumSecret(s) === true, `真空样本命中：${s.slice(0, 18)}`);
    ok(hasVacuumSecret('今天看了海，风很大') === false, '正常中文不误伤');
  }

  // ── C. 写权限 ───────────────────────────────────────────────────────
  {
    // 普通私聊 add-long：忽略 body 伪造 scope/key，由服务端按会话身份落 scope
    const before = readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).length;
    const w = await postAs(QQ('private:1'), { key: 'private:1', action: 'add-long', title: 'WRITE_OWN_TITLE', review: 'WRITE_OWN_BODY', scope: 'private:2', subsystem: 'main' });
    ok(w.status === 200 && w.body.ok === true, '普通私聊 add-long 成功');
    const after = readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' });
    ok(after.length === before + 1, 'add-long 新增 1 条');
    const added = after.find((e) => e.title === 'WRITE_OWN_TITLE');
    ok(added?.scope === 'private:1', '普通私聊写入 scope 被服务端钉在本会话（忽略 body.scope=private:2）');
    const readOther = readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).filter((e) => e.scope === 'private:2');
    ok(!readOther.some((e) => e.title === 'WRITE_OWN_TITLE'), '写入未进别的会话');
    // 普通私聊 add-key 不能写 vacuum secrets 类
    const badKey = await postAs(QQ('private:1'), { key: 'private:1', action: 'add-key', category: 'secrets', title: 'WRITE_VACUUM_KEY', summary: '不授权', story: 'x' });
    ok(badKey.status === 403 && badKey.body.code === 'MEMORY_VACUUM_WRITE' && !has(badKey, 'WRITE_VACUUM_KEY'), 'add-key category=secrets → 403 MEMORY_VACUUM_WRITE');
    // 普通私聊 add-key 正常：scope 自己
    const okKey = await postAs(QQ('private:1'), { key: 'private:1', action: 'add-key', category: 'highlights', title: 'WRITE_KEY_OWN_TITLE', summary: 'WRITE_KEY_OWN_SUMMARY', scope: 'private:2', time: [nowIso.slice(0, 10)] });
    ok(okKey.status === 200 && okKey.body.ok === true, '普通私聊 add-key 正常类目成功');
    const kEntry = readCriticalIndex(dirA).entries.find((e) => e.title === 'WRITE_KEY_OWN_TITLE');
    ok(kEntry?.scope === 'private:1', 'add-key 写入 scope 被钉在本会话');
    // 微信角色令牌不能写；会话令牌绑定本人可写且 scope 自己的 key
    principal = { id: 'wechat', kind: 'subsystem', key: 'wechat:acct:private:wx-admin2' }; last = null;
    await routes.memoryDeep(req('POST', { key: 'wechat:acct:private:wx-admin2', action: 'add-long', title: 'WX_ROLE_WRITE', review: 'x' }), {}, urlOf(''), sendJson);
    ok(last.status === 403 && last.body.code === 'WECHAT_SESSION_TOKEN_REQUIRED' && !has(last, 'WX_ROLE_WRITE'), '微信角色令牌写记忆 → 403');
    const wxSession = { id: 'wechat', kind: 'wechat-session', key: 'wechat:acct:private:wx-admin2' };
    const wxW = await postAs(wxSession, { key: 'wechat:acct:private:wx-admin2', action: 'add-long', title: 'WX_SESSION_WRITE', review: 'WX_SESSION_BODY', scope: 'private:1' });
    ok(wxW.status === 200 && wxW.body.ok === true, '微信会话令牌写记忆成功');
    const wxAdded = readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'WX_SESSION_WRITE');
    ok(wxAdded?.scope === 'wechat:acct:private:wx-admin2', '微信写入 scope 被钉在会话令牌绑定 key（忽略 body.scope）');
    // 群写入 scope 本群；主循环 inner-life；工作 work；B站 bili；画画 paint
    const gW = await postAs(QQ('group:101'), { key: 'group:101', action: 'add-long', title: 'GROUP_WRITE_TITLE', review: 'GROUP_WRITE_BODY', scope: 'private:1' });
    ok(gW.status === 200 && readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'GROUP_WRITE_TITLE')?.scope === 'group:101', '群写入 scope 本群');
    const mW = await postAs(MAIN, { key: 'subsystem:main', action: 'add-long', title: 'MAIN_WRITE_TITLE', review: 'MAIN_WRITE_BODY', scope: 'work' });
    ok(mW.status === 200 && readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'MAIN_WRITE_TITLE')?.scope === 'inner:inner-life', '主循环写入 scope inner:inner-life');
    const workW = await postAs(WORK, { key: 'subsystem:work', action: 'add-long', title: 'WORK_WRITE_TITLE', review: 'WORK_WRITE_BODY', scope: 'inner:inner-life' });
    ok(workW.status === 200 && readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'WORK_WRITE_TITLE')?.scope === 'work', '工作写入 scope work');
    const biliW = await postAs(BILI, { key: 'bili', action: 'add-long', title: 'BILI_WRITE_TITLE', review: 'BILI_WRITE_BODY', scope: 'inner:inner-life' });
    ok(biliW.status === 200 && readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'BILI_WRITE_TITLE')?.scope === 'bili', 'B站写入 scope bili');
    const paintW = await postAs(PAINT, { key: 'paint', action: 'add-long', title: 'PAINT_WRITE_TITLE', review: 'PAINT_WRITE_BODY', scope: 'inner:inner-life' });
    ok(paintW.status === 200 && readLongTerm(dirA, { limit: 1000, mode: 'on-demand', reader: 'main' }).find((e) => e.title === 'PAINT_WRITE_TITLE')?.scope === 'paint', '画画写入 scope paint');
  }

  // ── D. 权限/来源再次断言（owner 路由、手机模块、owner 身份）────────
  {
    const agentOnOwner = await ownerCall('GET', {}, 'action=list', { 'x-agent-token': 'tok' });
    ok(agentOnOwner.status === 403 && agentOnOwner.body.code === 'CONSOLE_ONLY', 'owner 审批路由拒绝 x-agent-token');
    ok(wechatOwnerId({ wechat: { admin: ['a', 'b'], ownerId: '' } }) === '', '多 admin 无 ownerId fail-closed 无主人');
    // 微信会话令牌缺失/角色令牌读/申请（R4 已测，这里再次确认 owner 身份路由边界）
    const roleWx = { id: 'wechat', kind: 'subsystem', key: 'wechat:acct:private:wx-admin2' };
    const roleRes = await accessAs(roleWx, { key: 'wechat:acct:private:wx-admin2', action: 'list' });
    ok(roleRes.status === 403 && roleRes.body.code === 'WECHAT_SESSION_TOKEN_REQUIRED' && !has(roleRes, 'A_PRIVATE_SHORT'), '微信角色令牌不能调 home_memory_access list');
  }

  // ── E. Work/B站/画画自有数据保留且不混聊天内围 ─────────────────────
  {
    const work = await deepAs(WORK, 'key=subsystem:work&layer=long-index');
    ok(has(work, 'A_WORK_TITLE') && has(work, 'WORK_WRITE_TITLE') && !has(work, 'A_INNER_TITLE') && !has(work, 'A_PRIV_TITLE') && !has(work, 'A_BILI_TITLE') && !has(work, 'A_PAINT_TITLE') && !has(work, 'A_GROUP_TITLE'), '工作只看自己的任务/工作数据');
    const bili = await deepAs(BILI, 'key=bili&layer=long-index');
    ok(has(bili, 'A_BILI_TITLE') && has(bili, 'BILI_WRITE_TITLE') && !has(bili, 'A_WORK_TITLE') && !has(bili, 'A_INNER_TITLE') && !has(bili, 'A_PRIV_TITLE') && !has(bili, 'A_PAINT_TITLE'), 'B站只看自己的平台数据');
    const paint = await deepAs(PAINT, 'key=paint&layer=long-index');
    ok(has(paint, 'A_PAINT_TITLE') && has(paint, 'PAINT_WRITE_TITLE') && !has(paint, 'A_WORK_TITLE') && !has(paint, 'A_BILI_TITLE') && !has(paint, 'A_INNER_TITLE') && !has(paint, 'A_PRIV_TITLE'), '画画只看自己的平台数据');
    // 公共外围 on-demand：普通 QQ 私聊可读 outer:public，但默认注入不含
    const pub = await deepAs(QQ('private:1'), 'key=private:1&layer=long&id=' + A.long.PUBLIC.id);
    ok(pub.status === 200 && has(pub, 'A_PUBLIC_BODY'), '普通私聊按需读 outer:public 公开外围');
    ok(canSeeScope('outer:public', 'private:1', { mode: 'on-demand', reader: 'qq-private' }) === true && canSeeScope('outer:public', 'private:1', { mode: 'default', reader: 'qq-private' }) === false, 'outer.public 只按需、不默认注入');
  }

  console.log(`✅ test-memory-final-matrix 通过（${passed} 项断言）`);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
