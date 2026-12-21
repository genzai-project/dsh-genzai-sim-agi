#!/usr/bin/env node
// @domain bili,config-security
// @gate
// @fast
// P77-S8：B站名单纯逻辑（src/bili-lists.js）表驱动门禁。
//   · 归一（数字 MID / trim / 去重保序 / 非法 warn）
//   · 保存校验（管理员/主人不可入黑名单 → BILI_LIST_ADMIN_BLACKLISTED，不静默丢弃）
//   · 判定矩阵（主人/管理员/白名单/陌生人/黑名单/黑名单∩白名单/管理员被手改进黑名单的运行时豁免）
//   · 出站 assertTarget / assertTextMentions（@ 昵称 fail-closed，不靠昵称猜人）
// 纯逻辑：不读写任何真实 data/config/~/.dsh，不发网络。
import assert from 'node:assert/strict';
import {
  BILI_MID_RE, BILI_ACCESS_CODES, isBiliDmAction, normalizeBiliMid, normalizeBiliAccess,
  validateBiliAccessForSave, createBiliAccessPolicy, createBiliAccessPolicyFromConfigs,
} from '../src/bili-lists.js';

let failures = 0;
let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; } catch (error) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${String(error?.message ?? error).split('\n').slice(0, 4).join('\n    ')}`);
  }
}

console.log('test-p77-s8-bili-lists（B站名单纯逻辑）');

// ── 1. normalizeBiliMid ─────────────────────────────────────────────
check('MID 正则：1~20 位纯数字、无前导 0', () => {
  assert.equal(BILI_MID_RE.test('1'), true);
  assert.equal(BILI_MID_RE.test('12345678901234567890'), true);
  assert.equal(BILI_MID_RE.test('123456789012345678901'), false);
  assert.equal(BILI_MID_RE.test('0123'), false);
  assert.equal(BILI_MID_RE.test('0'), false);
  assert.equal(BILI_MID_RE.test('123a'), false);
});
check('normalizeBiliMid：合法字符串/数字/大整数', () => {
  assert.equal(normalizeBiliMid(' 12345 '), '12345');
  assert.equal(normalizeBiliMid(1234567890123456), '1234567890123456');
  assert.equal(normalizeBiliMid(123n), '123');
  assert.equal(normalizeBiliMid('99999999999999999999'), '99999999999999999999');
});
check('normalizeBiliMid：非法一律空串（不猜测、不去掉非数字后硬转）', () => {
  for (const bad of ['', '  ', 0, -1, 1.5, NaN, Infinity, null, undefined, {}, [], true, '00123', '12 34', 'uid:123', '123\n456', '１２３', '+123', '1e5', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(normalizeBiliMid(bad), '', `应拒绝 ${String(bad)}`);
  }
});

// ── 2. normalizeBiliAccess ──────────────────────────────────────────
check('旧文件无 access / null / undefined → 空名单且无 warning', () => {
  for (const raw of [undefined, null, {}, []]) {
    const n = normalizeBiliAccess(raw);
    assert.deepEqual(n.dmWhitelist, []);
    assert.deepEqual(n.blacklist, []);
  }
  assert.equal(normalizeBiliAccess(undefined).warnings.length, 0);
  assert.equal(normalizeBiliAccess({}).warnings.length, 0);
});
check('数组/分隔字符串都能归一：trim、去重保序、支持数字和安全整数', () => {
  const n = normalizeBiliAccess({
    dmWhitelist: [' 2001 ', 2002, '2001', '2003\n2004，2005、2006;2007', '  '],
    blacklist: '6101, 6102\n6101；6103，6104',
  });
  assert.deepEqual(n.dmWhitelist, ['2001', '2002', '2003', '2004', '2005', '2006', '2007']);
  assert.deepEqual(n.blacklist, ['6101', '6102', '6103', '6104']);
  assert.equal(n.warnings.length, 0);
});
check('非法项丢弃但回报 warning（BILI_LIST_BAD_MID，按列表/值去重）；不悄悄改写成合法 MID', () => {
  const n = normalizeBiliAccess({
    dmWhitelist: ['abc', '00123', ' 42 ', 'abc', '42'],
    blacklist: 'x, 0, 5001, 12a, 5001',
  });
  assert.deepEqual(n.dmWhitelist, ['42']);
  assert.deepEqual(n.blacklist, ['5001']);
  const badWhitelist = n.warnings.filter((w) => w.list === 'dmWhitelist');
  const badBlacklist = n.warnings.filter((w) => w.list === 'blacklist');
  assert.equal(badWhitelist.length, 2, 'abc 与 00123 各一条（重复 abc 不重复报）');
  assert.equal(badBlacklist.length, 3, 'x / 0 / 12a 三条（重复 5001 合法；x 与 12a 不同）');
  assert.ok(n.warnings.every((w) => w.code === BILI_ACCESS_CODES.BAD_MID && typeof w.message === 'string' && w.message.length > 0));
  assert.ok(badWhitelist.some((w) => w.message.includes('abc')));
});
check('access 形态不对（字符串 JSON / 非对象 / 列表非数组）→ 空名单 + BAD_SHAPE / BAD_MID warning', () => {
  const fromJson = normalizeBiliAccess('{"blacklist":["7001"],"dmWhitelist":"7002"}');
  assert.deepEqual(fromJson.blacklist, ['7001']);
  assert.deepEqual(fromJson.dmWhitelist, ['7002']);
  const bad = normalizeBiliAccess('not json');
  assert.deepEqual(bad.blacklist, []);
  assert.equal(bad.warnings[0].code, BILI_ACCESS_CODES.BAD_SHAPE);
  const listBad = normalizeBiliAccess([1, 2]);
  assert.equal(listBad.warnings[0].code, BILI_ACCESS_CODES.BAD_SHAPE);
  const fieldBad = normalizeBiliAccess({ blacklist: { mid: '1' }, dmWhitelist: 12345 });
  assert.deepEqual(fieldBad.blacklist, []);
  assert.equal(fieldBad.warnings.some((w) => w.code === BILI_ACCESS_CODES.BAD_SHAPE && w.list === 'blacklist'), true);
  assert.deepEqual(fieldBad.dmWhitelist, ['12345']);
});
check('归一不静默删除黑名单里的管理员/主人（那是保存校验的职责；运行时才豁免）', () => {
  const n = normalizeBiliAccess({ blacklist: ['1001', '2002', '1001'] });
  assert.deepEqual(n.blacklist, ['1001', '2002']);
  assert.equal(n.warnings.length, 0);
});

// ── 3. validateBiliAccessForSave ────────────────────────────────────
check('保存校验：黑名单含管理员/主人 → 拒绝，code/error/hint/conflicts 明确', () => {
  const ownerRejected = validateBiliAccessForSave({ blacklist: ['1001', '5005'] }, { ownerMid: '1001', adminMids: [] });
  assert.equal(ownerRejected.ok, false);
  assert.equal(ownerRejected.code, 'BILI_LIST_ADMIN_BLACKLISTED');
  assert.equal(ownerRejected.error, '不能把管理员/主人加入黑名单');
  assert.ok(ownerRejected.hint.length > 10);
  assert.deepEqual(ownerRejected.conflicts, ['1001']);
  const adminRejected = validateBiliAccessForSave({ blacklist: '6006, 5005' }, { ownerMid: '1001', adminMids: ['6006'] });
  assert.equal(adminRejected.ok, false);
  assert.equal(adminRejected.code, BILI_ACCESS_CODES.ADMIN_BLACKLISTED);
  assert.deepEqual(adminRejected.conflicts, ['6006']);
  // 管理员在黑名单 + 白名单同时出现 → 仍然拒绝（黑名单优先于白名单，但管理员不可入黑）
  const both = validateBiliAccessForSave({ dmWhitelist: ['6006'], blacklist: ['6006'] }, { ownerMid: '1001', adminMids: ['6006'] });
  assert.equal(both.ok, false);
  assert.deepEqual(both.conflicts, ['6006']);
  // 字符串数字形态的管理员也认（trim 后）
  const spaced = validateBiliAccessForSave({ blacklist: [' 1001 '] }, { ownerMid: 1001, adminMids: [] });
  assert.equal(spaced.ok, false);
});
check('保存校验：不冲突时返回归一后的 access 与 warning（非法项不阻断保存但必须报）', () => {
  const ok = validateBiliAccessForSave({ dmWhitelist: ['2002', ' 2002 ', 'bad'], blacklist: ['3003', '2002'] }, { ownerMid: '1001', adminMids: ['4004'] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.access.dmWhitelist, ['2002']);
  assert.deepEqual(ok.access.blacklist, ['3003', '2002']);
  assert.equal(ok.warnings.length, 1);
  assert.equal(ok.warnings[0].code, BILI_ACCESS_CODES.BAD_MID);
  const empty = validateBiliAccessForSave(undefined, { ownerMid: '1001' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.access, { dmWhitelist: [], blacklist: [] });
});
check('保存校验：管理员只出现在白名单/普通名单不冲突；ownerMid 为空也能校验 adminMids', () => {
  const ok = validateBiliAccessForSave({ dmWhitelist: ['4004', '2002'], blacklist: ['3003'] }, { ownerMid: '', adminMids: ['4004'] });
  assert.equal(ok.ok, true);
  const rejected = validateBiliAccessForSave({ blacklist: ['4004'] }, { ownerMid: '', adminMids: ['4004'] });
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.conflicts, ['4004']);
});

// ── 4. 判定矩阵 ─────────────────────────────────────────────────────
const OWNER = '10001';
const ADMIN = '10002';
const WL = '20001';
const STRANGER = '30001';
const BLACK = '40001';
const BLACK_WL = '40002';
const BASE_ACCESS = { dmWhitelist: [WL, BLACK_WL], blacklist: [BLACK, BLACK_WL, ADMIN, OWNER] };
const basePolicy = createBiliAccessPolicy({ access: BASE_ACCESS, ownerMid: OWNER, adminMids: [ADMIN] });

check('isBiliDmAction：dm/dm-reply/dm_reply/DM/私信 → true；其它 false', () => {
  for (const a of ['dm', 'DM', 'dm-reply', 'dm_reply', 'dm:to', '私信', ' DM ']) assert.equal(isBiliDmAction(a), true, a);
  for (const a of ['interact', 'comment', 'reply', 'like', 'mention', 'share', 'favorite', '', null, 'dmx']) assert.equal(isBiliDmAction(a), false, String(a));
});

check('角色判定：owner/admin/whitelisted/blacklisted/member/unknown；运行时豁免管理员/主人', () => {
  assert.equal(basePolicy.roleOf(OWNER), 'owner');
  assert.equal(basePolicy.roleOf(ADMIN), 'admin');
  assert.equal(basePolicy.roleOf(WL), 'whitelisted');
  assert.equal(basePolicy.roleOf(STRANGER), 'member');
  assert.equal(basePolicy.roleOf(BLACK), 'blacklisted');
  assert.equal(basePolicy.roleOf(BLACK_WL), 'blacklisted', '黑名单∩白名单 → 黑名单优先');
  assert.equal(basePolicy.roleOf(''), 'unknown');
  assert.equal(basePolicy.roleOf('abc'), 'unknown');
  assert.equal(basePolicy.roleOf(undefined), 'unknown');
  assert.equal(basePolicy.isOwner(OWNER), true);
  assert.equal(basePolicy.isOwner(ADMIN), false);
  assert.equal(basePolicy.isOwner(WL), false);
  assert.equal(basePolicy.isAdmin(OWNER), true, '管理员集合 = owner ∪ adminMids');
  assert.equal(basePolicy.isAdmin(ADMIN), true);
  assert.equal(basePolicy.isAdmin(WL), false);
  assert.equal(basePolicy.isAdmin(' 10002 '), true);
  assert.equal(basePolicy.isAdmin('abc'), false);
});

check('黑名单命中：普通黑名单/黑名单∩白名单 true；管理员/主人即使被手改写进黑名单也 false（运行时豁免）', () => {
  assert.equal(basePolicy.isBlacklisted(BLACK), true);
  assert.equal(basePolicy.isBlacklisted(BLACK_WL), true);
  assert.equal(basePolicy.isBlacklisted(OWNER), false);
  assert.equal(basePolicy.isBlacklisted(ADMIN), false);
  assert.equal(basePolicy.isListedInBlacklist(OWNER), true, '配置里确实写了（诊断可见）');
  assert.equal(basePolicy.isListedInBlacklist(ADMIN), true);
  assert.equal(basePolicy.isListedInBlacklist(STRANGER), false);
  assert.equal(basePolicy.isBlacklisted(WL), false);
  assert.equal(basePolicy.isBlacklisted(''), false);
  assert.equal(basePolicy.isBlacklisted('abc'), false);
  assert.equal(basePolicy.isBlacklisted(40001), true, '数字形态也认');
});

check('私信回复矩阵：管理员/主人始终 true；白名单只放行白名单成员；黑名单优先；空名单只剩管理员/主人', () => {
  // 非空白名单
  assert.equal(basePolicy.canDmReply(OWNER), true);
  assert.equal(basePolicy.canDmReply(ADMIN), true);
  assert.equal(basePolicy.canDmReply(WL), true);
  assert.equal(basePolicy.canDmReply(STRANGER), false);
  assert.equal(basePolicy.canDmReply(BLACK), false);
  assert.equal(basePolicy.canDmReply(BLACK_WL), false, '黑名单∩白名单 → 黑名单优先');
  assert.equal(basePolicy.canDmReply(''), false);
  assert.equal(basePolicy.canDmReply('abc'), false);
  // 空白名单：只有主人/管理员能收私信回复
  const emptyWl = createBiliAccessPolicy({ access: { dmWhitelist: [], blacklist: [BLACK] }, ownerMid: OWNER, adminMids: [ADMIN] });
  assert.equal(emptyWl.canDmReply(OWNER), true);
  assert.equal(emptyWl.canDmReply(ADMIN), true);
  assert.equal(emptyWl.canDmReply(WL), false, '空白名单下白名单成员也只是一个陌生人');
  assert.equal(emptyWl.canDmReply(STRANGER), false);
  assert.equal(emptyWl.canDmReply(BLACK), false);
  assert.equal(emptyWl.summary.dmWhitelistActive, false);
  assert.equal(basePolicy.summary.dmWhitelistActive, true);
});

check('互动判定 canInteractWith：白名单不约束评论/@/点赞等；黑名单一律 false；管理员/主人豁免；缺失/非法 false（出站 fail-closed）', () => {
  const emptyWl = createBiliAccessPolicy({ access: { dmWhitelist: [], blacklist: [BLACK, ADMIN, OWNER] }, ownerMid: OWNER, adminMids: [ADMIN] });
  for (const p of [basePolicy, emptyWl]) {
    assert.equal(p.canInteractWith(STRANGER), true, '陌生人的评论/@ 不受私信白名单影响');
    assert.equal(p.canInteractWith(WL), true);
    assert.equal(p.canInteractWith(OWNER), true);
    assert.equal(p.canInteractWith(ADMIN), true);
    assert.equal(p.canInteractWith(BLACK), false);
    assert.equal(p.canInteractWith(''), false);
    assert.equal(p.canInteractWith('abc'), false);
  }
  assert.equal(basePolicy.canInteractWith(BLACK_WL), false, '黑名单∩白名单也不可互动');
});

check('黑名单 > 管理员/主人 > 白名单 > 默认拒绝（仅私信）：同一 MID 同时命中时的优先级表', () => {
  const rows = [
    // [mid, inWhite, inBlack, isOwner, isAdmin, expectDm, expectInteract]
    ['50001', false, true, false, false, false, false],
    ['50002', true, true, false, false, false, false],
    ['50003', true, false, false, false, true, true],
    ['50004', false, false, false, false, false, true],
    ['50005', false, true, true, false, true, true],
    ['50006', false, true, false, true, true, true],
    ['50007', true, true, false, true, true, true],
  ];
  for (const [mid, inWhite, inBlack, isOwner, isAdmin, expectDm, expectInteract] of rows) {
    const p = createBiliAccessPolicy({
      access: { dmWhitelist: inWhite ? [mid] : [], blacklist: inBlack ? [mid] : [] },
      ownerMid: isOwner ? mid : '90001',
      adminMids: isAdmin ? [mid] : [],
    });
    assert.equal(p.canDmReply(mid), expectDm, `dm ${mid}`);
    assert.equal(p.canInteractWith(mid), expectInteract, `interact ${mid}`);
  }
});

// ── 5. filterItems ──────────────────────────────────────────────────
check('filterItems：去掉黑名单项（管理员/主人豁免）、保留不可识别项、不修改原数组、支持自定义 getMid', () => {
  const items = [
    { id: 1, mid: OWNER, text: '主人' },
    { id: 2, mid: ADMIN, text: '管理员（被手改写进黑名单也豁免）' },
    { id: 3, mid: WL, text: '白名单' },
    { id: 4, mid: BLACK, text: '黑名单正文' },
    { id: 5, mid: BLACK_WL, text: '黑名单∩白名单' },
    { id: 6, mid: '', text: '无 MID（不可识别边界）' },
    { id: 7, mid: 'not-a-mid', text: '非数字 MID（不可识别边界）' },
  ];
  const snapshot = JSON.stringify(items);
  const out = basePolicy.filterItems(items, (x) => x.mid);
  assert.deepEqual(out.map((x) => x.id), [1, 2, 3, 6, 7]);
  assert.equal(JSON.stringify(items), snapshot, '不得修改入参');
  assert.equal(out.some((x) => String(x.text).includes('黑名单正文')), false);
  const nested = [{ user: { mid: BLACK }, t: 'x' }, { user: { mid: WL }, t: 'y' }, { member: { mid: ADMIN }, t: 'z' }, { member: { mid: BLACK }, t: 'w' }];
  assert.deepEqual(basePolicy.filterItems(nested, (x) => x.user?.mid ?? x.member?.mid).map((x) => x.t), ['y', 'z']);
  // 默认 getMid 支持 mid / user.mid / member.mid / author.mid / uid
  assert.equal(basePolicy.filterItems([{ mid: BLACK }, { user: { mid: BLACK } }, { member: { mid: BLACK } }, { author: { mid: BLACK } }, { uid: BLACK }, { uid: WL }]).length, 1);
  // getMid 抛错 → 视为不可识别，不整批崩
  assert.equal(basePolicy.filterItems([{ mid: BLACK }, { mid: WL }], () => { throw new Error('boom'); }).length, 2);
  assert.deepEqual(basePolicy.filterItems(null), []);
  assert.deepEqual(basePolicy.filterItems([], (x) => x.mid), []);
});

// ── 6. assertTarget / assertTargets ────────────────────────────────
check('assertTarget：黑名单 → BILI_BLACKLISTED_TARGET（互动/私信/点赞/@/分享都拒，带 error/hint）', () => {
  for (const action of ['interact', 'reply', 'like', 'mention', 'share', 'favorite', 'dm']) {
    const v = basePolicy.assertTarget(BLACK, action);
    assert.equal(v.ok, false, action);
    assert.equal(v.code, 'BILI_BLACKLISTED_TARGET');
    assert.ok(v.error.includes('黑名单'));
    assert.ok(v.hint.includes('本地'));
    assert.ok(v.hint.includes('不会修改') || v.hint.includes('不会修改 B站') || v.hint.includes('不会修改 B站站内设置'));
  }
  // 黑名单∩白名单 → 仍按黑名单拒（黑名单优先于白名单）
  const bw = basePolicy.assertTarget(BLACK_WL, 'dm');
  assert.equal(bw.ok, false);
  assert.equal(bw.code, 'BILI_BLACKLISTED_TARGET');
});
check('assertTarget：私信白名单拒绝非主人 → BILI_DM_NOT_ALLOWED；其它动作放行', () => {
  const v = basePolicy.assertTarget(STRANGER, 'dm');
  assert.equal(v.ok, false);
  assert.equal(v.code, 'BILI_DM_NOT_ALLOWED');
  assert.ok(v.error.includes('私信'));
  assert.ok(v.hint.includes('私信回复白名单'));
  assert.equal(basePolicy.assertTarget(STRANGER, 'dm-reply').code, 'BILI_DM_NOT_ALLOWED');
  assert.equal(basePolicy.assertTarget(STRANGER, 'reply').ok, true);
  assert.equal(basePolicy.assertTarget(STRANGER, 'like').ok, true);
  assert.equal(basePolicy.assertTarget(STRANGER, 'mention').ok, true);
  // 空白名单下白名单成员也拒私信
  const emptyWl = createBiliAccessPolicy({ access: { dmWhitelist: [], blacklist: [] }, ownerMid: OWNER, adminMids: [ADMIN] });
  const e = emptyWl.assertTarget(WL, 'dm');
  assert.equal(e.ok, false);
  assert.equal(e.code, 'BILI_DM_NOT_ALLOWED');
  assert.equal(emptyWl.assertTarget(ADMIN, 'dm').ok, true);
  assert.equal(emptyWl.assertTarget(OWNER, 'dm').ok, true);
  // 白名单成员私信 ok
  assert.equal(basePolicy.assertTarget(WL, 'dm').ok, true);
  assert.equal(basePolicy.assertTarget(WL, 'dm-reply').ok, true);
});
check('assertTarget：缺失/非数字目标一律 fail-closed（BILI_TARGET_UNKNOWN），管理员/主人豁免黑名单后放行', () => {
  for (const bad of ['', null, undefined, 0, 'abc', '00123', '12 34', {}, true]) {
    for (const action of ['interact', 'dm']) {
      const v = basePolicy.assertTarget(bad, action);
      assert.equal(v.ok, false, `${String(bad)} ${action}`);
      assert.equal(v.code, 'BILI_TARGET_UNKNOWN');
      assert.ok(v.error.length > 0 && v.hint.length > 0);
    }
  }
  // 管理员/主人被手改进黑名单：运行时放行（dm 也放行）
  assert.equal(basePolicy.assertTarget(OWNER, 'dm').ok, true);
  assert.equal(basePolicy.assertTarget(ADMIN, 'dm').ok, true);
  assert.equal(basePolicy.assertTarget(ADMIN, 'like').ok, true);
  // 数字目标
  assert.equal(basePolicy.assertTarget(20001, 'dm').ok, true);
  assert.equal(basePolicy.assertTarget(' 20001 ', 'dm').ok, true);
});
check('assertTargets：逐个校验，第一个失败即返回', () => {
  assert.equal(basePolicy.assertTargets([WL, STRANGER], 'mention').ok, true);
  const v = basePolicy.assertTargets([WL, BLACK, OWNER], 'mention');
  assert.equal(v.ok, false);
  assert.equal(v.code, 'BILI_BLACKLISTED_TARGET');
  assert.equal(basePolicy.assertTargets([], 'mention').ok, true);
  assert.equal(basePolicy.assertTargets([WL, ''], 'mention').code, 'BILI_TARGET_UNKNOWN');
});

// ── 7. assertTextMentions ───────────────────────────────────────────
const names = ['主人阿语', '管理员大人'];
const mentionPolicy = basePolicy;
check('正文无 @ → 放行', () => {
  for (const text of ['', '今天天气不错', '没有 at 符号']) {
    if (text.includes('@')) continue;
    assert.equal(mentionPolicy.assertTextMentions(text, { allowedNames: names }).ok, true, text);
  }
  assert.equal(mentionPolicy.assertTextMentions(undefined, { allowedNames: names }).ok, true);
});
check('@ 主人/管理员登记昵称（含数字 mid 形态、全角＠、标点边界）→ 放行', () => {
  for (const text of ['@主人阿语 你好', '开头 @主人阿语，然后正文', '@管理员大人 看一下', '@10001 在吗', '＠管理员大人！', '(@主人阿语)']) {
    const v = mentionPolicy.assertTextMentions(text, { allowedNames: names });
    assert.equal(v.ok, true, `${text} → ${v.code ?? ''} ${v.error ?? ''}`);
  }
});
check('未解析的 @昵称（哪怕看起来像白名单成员/陌生人）→ BILI_MENTION_UNRESOLVED（不靠昵称猜人）', () => {
  // 邮箱形态用隐私门禁登记的占位值（user@example.com，非真实邮箱）验证「@ 夹在词中间也一律拒绝」的语义。
  for (const text of ['@张三 你好', '@路人甲', '正文 @某UP主 末尾', '@主人阿语 和 @张三 一起', '@主人阿语婆 你好', '联系 user@example.com', '结尾 @', '＠张三']) {
    const v = mentionPolicy.assertTextMentions(text, { allowedNames: names });
    assert.equal(v.ok, false, text);
    assert.equal(v.code, 'BILI_MENTION_UNRESOLVED', text);
    assert.ok(Array.isArray(v.mentions) && v.mentions.length > 0);
    assert.ok(v.error.includes('无法可靠解析'));
    assert.ok(v.hint.includes('去掉'));
  }
});
check('resolved 结构化目标（已解析 MID）：非黑名单放行其昵称；黑名单/缺失 MID → 拒绝', () => {
  const ok = mentionPolicy.assertTextMentions('@小鱼干 说得好', { resolved: [{ mid: WL, name: '小鱼干' }], allowedNames: names });
  assert.equal(ok.ok, true);
  // 同一名字换成一个非管理员/非黑名单 mid 也能放行（名字来自已校验目标，而非全局猜名）
  const ok2 = mentionPolicy.assertTextMentions('@顺带一提 你好', { resolved: [{ mid: STRANGER, name: '顺带一提' }] });
  assert.equal(ok2.ok, true);
  // 黑名单目标：即使正文点名了，也直接 BILI_BLACKLISTED_TARGET
  const black = mentionPolicy.assertTextMentions('@黑名单鱼 你好', { resolved: [{ mid: BLACK, name: '黑名单鱼' }], allowedNames: names });
  assert.equal(black.ok, false);
  assert.equal(black.code, 'BILI_BLACKLISTED_TARGET');
  // resolved 目标缺失/非法 MID → fail-closed
  const missing = mentionPolicy.assertTextMentions('@某人 你好', { resolved: [{ name: '某人' }] });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'BILI_TARGET_UNKNOWN');
  const badMid = mentionPolicy.assertTextMentions('@某人 你好', { resolved: [{ mid: 'abc', name: '某人' }] });
  assert.equal(badMid.code, 'BILI_TARGET_UNKNOWN');
  // 管理员/主人被手改进黑名单 → 运行时豁免，resolved 放行
  const admin = mentionPolicy.assertTextMentions('@管理号 你好', { resolved: [{ mid: ADMIN, name: '管理号' }] });
  assert.equal(admin.ok, true);
  // 不带 name 的 resolved（只有 mid）仍校验目标；正文没有 @ → ok；正文出现 @数字 mid → 放行
  assert.equal(mentionPolicy.assertTextMentions('普通正文', { resolved: [{ mid: WL }] }).ok, true);
  assert.equal(mentionPolicy.assertTextMentions(`@${WL} 你好`, { resolved: [{ mid: WL }] }).ok, true);
});
check('allowedNames 里的名字不会让黑名单目标蒙混：resolved 里带黑名单 mid 时先拒', () => {
  const v = mentionPolicy.assertTextMentions('@管理员大人 你好', { allowedNames: names, resolved: [{ mid: BLACK, name: '管理员大人' }] });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'BILI_BLACKLISTED_TARGET');
  // resolved 是合法目标但正文 @ 的是未解析的另一个名字 → 拒绝
  const v2 = mentionPolicy.assertTextMentions('@管理员大人 @陌生名 你好', { allowedNames: names, resolved: [{ mid: WL, name: '小鱼干' }] });
  assert.equal(v2.ok, false);
  assert.equal(v2.code, 'BILI_MENTION_UNRESOLVED');
  assert.deepEqual(v2.mentions, ['@陌生名']);
});
check('昵称含空格/前缀关系时最长匹配 + 边界校验', () => {
  const p = createBiliAccessPolicy({ access: { blacklist: [] }, ownerMid: OWNER });
  assert.equal(p.assertTextMentions('@鱼 丸子 你好', { resolved: [{ mid: WL, name: '鱼 丸子' }] }).ok, true);
  assert.equal(p.assertTextMentions('@鱼 丸子2 你好', { resolved: [{ mid: WL, name: '鱼 丸子' }] }).ok, false);
  assert.equal(p.assertTextMentions('@ab @abc 你好', { resolved: [{ mid: WL, name: 'ab' }, { mid: STRANGER, name: 'abc' }] }).ok, true);
});

// ── 8. createBiliAccessPolicyFromConfigs ────────────────────────────
check('createBiliAccessPolicyFromConfigs：owner=bili.owner.mid，admin=owner ∪ unified.admin.biliMid，access=bili.access', () => {
  const p = createBiliAccessPolicyFromConfigs({
    bili: { owner: { mid: OWNER }, access: { dmWhitelist: [WL], blacklist: [BLACK, ADMIN] } },
    unified: { admin: { biliMid: ADMIN } },
  });
  assert.equal(p.isOwner(OWNER), true);
  assert.equal(p.isAdmin(ADMIN), true);
  assert.equal(p.isBlacklisted(ADMIN), false, '运行时豁免手改进黑名单的管理员');
  assert.equal(p.isBlacklisted(BLACK), true);
  assert.equal(p.canDmReply(WL), true);
  assert.equal(p.canDmReply(STRANGER), false);
  assert.deepEqual([...p.summary.adminMids].sort(), [OWNER, ADMIN].sort());
  // 旧配置：无 access / 无 unified / 数字 ownerMid
  const legacy = createBiliAccessPolicyFromConfigs({ bili: { owner: { mid: 10001 } }, unified: {} });
  assert.equal(legacy.canDmReply('10001'), true);
  assert.equal(legacy.canDmReply(STRANGER), false);
  assert.equal(legacy.isBlacklisted(BLACK), false);
  const none = createBiliAccessPolicyFromConfigs();
  assert.equal(none.canDmReply(OWNER), false);
  assert.equal(none.assertTarget(OWNER, 'dm').code, 'BILI_DM_NOT_ALLOWED');
});
check('策略对象不可变（summary/arrays frozen；返回对象冻结）', () => {
  assert.equal(Object.isFrozen(basePolicy), true);
  assert.equal(Object.isFrozen(basePolicy.summary), true);
  assert.equal(Object.isFrozen(basePolicy.summary.dmWhitelist), true);
  assert.equal(Object.isFrozen(basePolicy.summary.blacklist), true);
  assert.equal(Object.isFrozen(basePolicy.summary.effectiveBlacklist), true);
  assert.throws(() => { basePolicy.summary.blacklist.push('99999'); });
  assert.deepEqual(basePolicy.summary.effectiveBlacklist.slice().sort(), [BLACK, BLACK_WL].sort());
});
check('warnings 原样可读：策略 warnings = 归一 warnings（不吞非法 MID提示）', () => {
  const p = createBiliAccessPolicy({ access: { blacklist: ['40001', 'oops'] }, ownerMid: OWNER });
  assert.equal(p.warnings.length, 1);
  assert.equal(p.warnings[0].code, BILI_ACCESS_CODES.BAD_MID);
});

console.log(`\n${failures ? '❌' : '✅'} test-p77-s8-bili-lists：${passed} 组通过，${failures} 组失败`);
if (failures) process.exit(1);
