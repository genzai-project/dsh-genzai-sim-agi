// @domain config-security,bridge
// 微信三名单与群聊触发（P73-S1）：黑名单 > 管理员 > 白名单 > 拒；私聊白名单即醒；
// 群聊默认只被 @/叫名字/引用叫醒；自由插话默认关，开时受概率、冷却、每分钟上限约束且可复现。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWechatConfig } from '../src/wechat/config.js';
import {
  normalizeMentionText, findMentionedName, isMentioned, evaluateWechatAccess,
  evaluateWechatSendTarget, evaluateWechatTrigger, evaluateWechatInbound,
} from '../src/wechat/policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };

const base = normalizeWechatConfig({
  admin: ['wxid_owner'],
  allow: { private: ['wxid_friend'], groups: ['10001@chatroom'] },
  deny: { users: ['wxid_bad'] },
  group: { requireAt: true, names: ['小助手'], aliases: ['阿助'] },
});

// ── 共用 policy-cases.json 全部跑一遍 ──────────────────────────────────────
{
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'policy-cases.json'), 'utf8'));
  ok(Array.isArray(fixture.cases) && fixture.cases.length >= 20, 'policy-cases 夹具存在且覆盖足够场景');
  const seen = new Set();
  for (const item of fixture.cases) {
    ok(!seen.has(item.id), `policy-case id 唯一：${item.id}`);
    seen.add(item.id);
    ok(Object.prototype.hasOwnProperty.call(fixture.configs, item.config), `${item.id} 引用的 config 存在`);
    const config = normalizeWechatConfig(fixture.configs[item.config]);
    const opts = item.options || {};
    const state = opts.state !== undefined ? structuredClone(opts.state) : undefined;
    const messageBefore = JSON.stringify(item.message);
    const configBefore = JSON.stringify(config);
    const r = evaluateWechatInbound(config, item.message, {
      now: opts.now, rng: () => opts.rngValue, state,
    });
    ok(r.wake === item.expect.wake, `${item.id} wake 期望 ${item.expect.wake} 实际 ${r.wake}（reason=${r.reason}）`);
    ok(r.reason === item.expect.reason, `${item.id} reason 期望 ${item.expect.reason} 实际 ${r.reason}`);
    ok(r.code === item.expect.code, `${item.id} code 期望 ${JSON.stringify(item.expect.code)} 实际 ${JSON.stringify(r.code)}`);
    if (item.expect.retryAfterMs !== undefined) eq(r.retryAfterMs, item.expect.retryAfterMs, `${item.id} retryAfterMs`);
    if (item.expectState !== undefined) eq(state, item.expectState, `${item.id} state 更新`);
    if (!r.access.allowed) ok(r.access.reason === 'blacklisted' || r.access.reason === 'not_whitelisted' || r.access.reason === 'invalid_chat',
      `${item.id} 未准入时 access 给明原因`);
    ok(JSON.stringify(config) === configBefore && JSON.stringify(item.message) === messageBefore, `${item.id} 判定不改配置/消息`);
  }
  const reasons = new Set(fixture.cases.map((item) => item.expect.reason));
  for (const need of ['denied', 'admin', 'private_whitelisted', 'not_whitelisted', 'mention_at', 'mention_name',
    'mention_quote', 'free_chat_disabled', 'free_chat', 'free_chat_missed', 'free_chat_cooldown',
    'free_chat_rate_limited', 'group_open']) {
    ok(reasons.has(need), `policy-cases 覆盖触发/拒绝原因码 ${need}`);
  }
}

// ── 三名单准入：入站与发送同源 ────────────────────────────────────────────
{
  const access = (config, input) => evaluateWechatAccess(config, input);
  eq(access(base, { chatType: 'private', chatId: 'wxid_owner', senderId: 'wxid_owner' }),
    { allowed: true, reason: 'admin', code: '' }, '管理员私聊允许（不受私聊白名单限制）');
  eq(access(base, { chatType: 'private', chatId: 'wxid_friend', senderId: 'wxid_friend' }),
    { allowed: true, reason: 'whitelist_private', code: '' }, '白名单私聊允许');
  eq(access(base, { chatType: 'private', chatId: 'wxid_stranger', senderId: 'wxid_stranger' }),
    { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' }, '白名单外私聊拒绝');
  eq(access(base, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend' }),
    { allowed: true, reason: 'whitelist_group', code: '' }, '白名单群允许');
  eq(access(base, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_any_member' }),
    { allowed: true, reason: 'whitelist_group', code: '' }, '白名单群内非好友成员也准入（群级白名单）');
  eq(access(base, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_bad' }),
    { allowed: false, reason: 'blacklisted', code: 'WECHAT_BLACKLISTED' }, '黑名单用户在群内被拒（黑名单优先于群白名单）');
  eq(access(base, { chatType: 'group', chatId: '99999@chatroom', senderId: 'wxid_owner' }),
    { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' }, '未授权群：管理员身份不绕过群白名单');
  eq(access({ ...base, admin: ['wxid_owner'], deny: { users: ['wxid_owner'] } }, { chatType: 'private', chatId: 'wxid_owner', senderId: 'wxid_owner' }),
    { allowed: false, reason: 'blacklisted', code: 'WECHAT_BLACKLISTED' }, '黑名单最先：管理员同时被列黑名单也拒');
  eq(access(base, { chatType: 'channel', chatId: 'x', senderId: 'x' }),
    { allowed: false, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' }, '非法 chatType 拒绝');
  eq(access(base, { chatType: 'private', chatId: '', senderId: 'wxid_owner' }),
    { allowed: false, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' }, '空 chatId 拒绝');
  eq(access(undefined, { chatType: 'private', chatId: 'wxid_owner', senderId: 'wxid_owner' }),
    { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' }, '空配置全部拒绝（默认不放行任何人）');
  // 入参可以是未归一配置：内部会先 normalize（名单字符串也能拆）
  eq(access({ admin: 'wxid_owner', allow: { groups: '10001@chatroom' }, deny: { users: 'wxid_bad' } },
    { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend' }),
  { allowed: true, reason: 'whitelist_group', code: '' }, '未归一的原始配置也能正确准入');

  // 发送侧：同一套名单
  const send = (input) => evaluateWechatSendTarget(base, input);
  eq(send({ chatType: 'private', chatId: 'wxid_owner' }), { allowed: true, reason: 'admin', code: '' }, '发送给管理员私聊允许');
  eq(send({ chatType: 'private', chatId: 'wxid_friend' }), { allowed: true, reason: 'whitelist_private', code: '' }, '发送给白名单好友允许');
  eq(send({ chatType: 'private', chatId: 'wxid_stranger' }), { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' },
    '发送给白名单外私聊拒绝');
  eq(send({ chatType: 'private', chatId: 'wxid_bad' }), { allowed: false, reason: 'blacklisted', code: 'WECHAT_BLACKLISTED' },
    '发送给黑名单用户拒绝');
  eq(send({ chatType: 'group', chatId: '10001@chatroom' }), { allowed: true, reason: 'whitelist_group', code: '' }, '发送到白名单群允许');
  eq(send({ chatType: 'group', chatId: '99999@chatroom' }), { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' },
    '发送到非白名单群拒绝');
  eq(evaluateWechatSendTarget({ ...base, admin: ['wxid_owner', '88888@chatroom'] }, { chatType: 'group', chatId: '88888@chatroom' }),
    { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' }, '管理员名单不代替群白名单（把群 id 填进 admin 也没用）');
  eq(evaluateWechatSendTarget({ ...base, deny: { users: ['wxid_owner'] } }, { chatType: 'private', chatId: 'wxid_owner' }),
    { allowed: false, reason: 'blacklisted', code: 'WECHAT_BLACKLISTED' }, '发送给被拉黑的管理员也拒绝');
  eq(evaluateWechatSendTarget(base, { chatType: 'channel', chatId: 'x' }),
    { allowed: false, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' }, '发送侧非法 chatType 拒绝');
}

// ── isMentioned / findMentionedName：@ 与名字兜底 ─────────────────────────
{
  ok(isMentioned('@小助手 你好', ['小助手']), '文本里的 @小助手 命中');
  ok(isMentioned('小 助 手 在吗', ['小助手']), '去掉空白后命中');
  ok(isMentioned('小助手在吗', ['@小助手']), '名字前导 @ 归一后命中');
  ok(isMentioned('小\u200b助\u200c手 在吗', ['小助手']), '零宽字符不阻断命中');
  ok(isMentioned('hello ALICE', ['alice']), 'ASCII 名字大小写不敏感');
  ok(isMentioned('ＡＬＩＣＥ 在吗', ['alice']), '全角字母 NFKC 归一后命中');
  ok(isMentioned({ text: '阿助出来玩' }, ['小助手', '阿助']), '消息对象取 text 字段');
  ok(isMentioned('阿 助 出来玩', '阿助'), 'names 可传单个字符串');
  ok(!isMentioned('今天吃什么', ['小助手', '阿助']), '没叫名字不命中');
  ok(!isMentioned('', ['小助手']) && !isMentioned('小助手', []) && !isMentioned('小助手', ['', '  ', '@']), '空文本/空名单/空名字不命中');
  ok(!isMentioned(null, ['小助手']) && !isMentioned('小助手', null), 'null 输入不抛错且不命中');
  ok(findMentionedName('阿助你好，小助手也在', ['阿助', '小助手']) === '阿助'
    && findMentionedName('阿助你好，小助手也在', ['小助手', '阿助']) === '小助手', 'findMentionedName 按配置顺序返回第一个命中项');
  ok(findMentionedName('小助手在吗', ['小助手']) === '小助手' && findMentionedName('没有', ['小助手']) === '', 'findMentionedName 返回原配置名或空串');
  ok(normalizeMentionText(' Ａ B\u200b ') === 'ab', 'normalizeMentionText 去空白/零宽、NFKC、小写');
}

// ── evaluateWechatTrigger：布尔输入直测与优先级 ───────────────────────────
{
  const trig = (input, options) => evaluateWechatTrigger(input, options);
  ok(trig({}).reason === 'invalid_chat' && trig({}).code === 'WECHAT_INVALID_CHAT', '缺 chatType → invalid_chat');
  ok(trig({ chatType: 'private', denied: true, isAdmin: true }).reason === 'denied', 'denied 压过管理员（私聊）');
  ok(trig({ chatType: 'group', denied: true, isWhitelisted: true, mentionedMe: true }).reason === 'denied', 'denied 压过群白名单/@');
  ok(trig({ chatType: 'private', isAdmin: true, isWhitelisted: true }).reason === 'admin', '管理员优先于白名单原因码');
  ok(trig({ chatType: 'private', isWhitelisted: true }).wake === true, '私聊白名单直接醒');
  ok(trig({ chatType: 'private' }).reason === 'not_whitelisted', '私聊不在名单不醒');
  ok(trig({ chatType: 'group', isWhitelisted: false, mentionedMe: true, isAdmin: true }).reason === 'not_whitelisted', '群未在白名单：即使 @ 与管理员也不醒');
  const direct = { chatType: 'group', isWhitelisted: true, mentionedMe: true, mentionedName: true, quotedMe: true };
  ok(trig(direct).reason === 'mention_at', '@ 的优先级高于叫名字和引用');
  ok(trig({ ...direct, mentionedMe: false }).reason === 'mention_name', '叫名字优先于引用');
  ok(trig({ ...direct, mentionedMe: false, mentionedName: false }).reason === 'mention_quote', '引用她的消息也醒');
  const noRng = () => { throw new Error('直接点名不应掷骰'); };
  ok(trig(direct, { rng: noRng, now: 1800000000000 }).wake === true, '直接点名不调用 rng');
  ok(trig({ chatType: 'group', isWhitelisted: true, text: '小 助 手 在吗' },
    { group: { requireAt: true, names: ['小助手'], aliases: [], freeChat: { enabled: false } }, rng: noRng }).reason === 'mention_name',
  'trigger 也支持从 text + group.names/aliases 兜底识别叫名字');
  ok(trig({ chatType: 'group', isWhitelisted: true }, { rng: noRng, now: 1800000000000 }).reason === 'free_chat_disabled',
    '自由插话默认关：不掷骰、不醒');
  ok(trig({ chatType: 'group', isWhitelisted: true }, { group: { requireAt: false, freeChat: { enabled: true } }, rng: noRng }).reason === 'group_open',
    'requireAt=false：白名单群普通消息直接醒，不掷骰');
  // 别名也算名字
  ok(trig({ chatType: 'group', isWhitelisted: true, text: '阿助在吗' },
    { group: { requireAt: true, names: ['小助手'], aliases: ['阿助'], freeChat: { enabled: false } } }).reason === 'mention_name',
  'text 命中别名 → mention_name');
  // 非布尔真值不生效（不把 "false" 这类字符串当 true）
  ok(trig({ chatType: 'group', isWhitelisted: true, mentionedMe: 'true' }).reason === 'free_chat_disabled',
    'trigger 输入只认布尔 true；"true" 字符串不当作 @');
}

// ── 自由插话：状态、冷却、每分钟上限、rng 边界 ────────────────────────────
{
  const t = 1800000000000;
  const groupCfg = (freeChat) => ({ requireAt: true, names: [], aliases: [], freeChat });
  const plain = { chatType: 'group', isWhitelisted: true };
  const state = {};
  let clock = t;
  let roll = 0.4;
  let rngCalls = 0;
  const rng = () => { rngCalls += 1; return roll; };
  const opts = (freeChat) => ({ group: groupCfg(freeChat), rng, now: clock, state });

  let r = evaluateWechatTrigger(plain, opts({ enabled: true, chance: 0.5, cooldownSec: 30, maxRepliesPerMinute: 5 }));
  ok(r.wake === true && r.reason === 'free_chat' && r.freeChat.roll === 0.4 && rngCalls === 1, '自由插话：0.4 < 0.5 命中并记录 roll');
  eq(state, { lastFreeChatAt: t, freeChatTimes: [t] }, '命中后写入 state（lastFreeChatAt/freeChatTimes）');

  clock = t + 10000; roll = 0.1;
  const callsBefore = rngCalls;
  r = evaluateWechatTrigger(plain, opts({ enabled: true, chance: 0.5, cooldownSec: 30, maxRepliesPerMinute: 5 }));
  ok(r.wake === false && r.reason === 'free_chat_cooldown' && r.code === 'WECHAT_FREE_CHAT_COOLDOWN' && r.retryAfterMs === 20000,
    '冷却期内拒绝并给出剩余冷却毫秒');
  ok(rngCalls === callsBefore, '冷却拦截发生在掷骰之前（不消耗 rng）');
  eq(state.lastFreeChatAt, t, '冷却拒绝不改 state');

  clock = t + 30000; roll = 0.6;
  r = evaluateWechatTrigger(plain, opts({ enabled: true, chance: 0.5, cooldownSec: 30, maxRepliesPerMinute: 5 }));
  ok(r.wake === false && r.reason === 'free_chat_missed' && r.code === 'WECHAT_NOT_ADDRESSED' && r.freeChat.roll === 0.6,
    '冷却结束但掷骰未中 → free_chat_missed');
  eq(state.freeChatTimes, [t], '未中不改 state');

  roll = 0.1;
  r = evaluateWechatTrigger(plain, opts({ enabled: true, chance: 0.5, cooldownSec: 30, maxRepliesPerMinute: 5 }));
  ok(r.wake === true && r.reason === 'free_chat', '冷却结束且掷中 → 再次 free_chat');
  eq(state, { lastFreeChatAt: t + 30000, freeChatTimes: [t, t + 30000] }, '第二次命中追加记录');

  // 冷却 5s、每分钟 2 条：30s 冷却下永远碰不到上限；短冷却会真正触发 rate limit。
  const st2 = {};
  const fc2 = { enabled: true, chance: 1, cooldownSec: 5, maxRepliesPerMinute: 2 };
  clock = t; roll = 0;
  let calls2 = 0;
  const rng2 = () => { calls2 += 1; return roll; };
  const opts2 = (st) => ({ group: groupCfg(fc2), rng: rng2, now: clock, state: st });
  ok(evaluateWechatTrigger(plain, opts2(st2)).wake === true, 'chance=1 且 roll=0 命中');
  clock = t + 5000;
  ok(evaluateWechatTrigger(plain, opts2(st2)).wake === true, '5s 冷却到点后可再次命中');
  clock = t + 10000;
  const callsBeforeRate = calls2;
  r = evaluateWechatTrigger(plain, opts2(st2));
  ok(r.wake === false && r.reason === 'free_chat_rate_limited' && r.code === 'WECHAT_RATE_LIMITED' && r.retryAfterMs === 50000,
    '每分钟上限 2 条：冷却已过也拒绝，retryAfterMs 指向最早一条过期');
  ok(calls2 === callsBeforeRate, '每分钟上限拦截发生在掷骰之前');
  eq(st2.freeChatTimes, [t, t + 5000], '限频拒绝不改 state');
  // 精确边界：恰好在最后一次 + 冷却 时允许；恰好 60s 窗口边界的记录已过期
  clock = t + 60000;
  ok(evaluateWechatTrigger(plain, opts2(st2)).wake === true, '最早一条滑出 60s 窗口后恢复放行');

  // rng 脏值：不中（失败方向必须是安静）
  for (const value of [1, 2, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const st = {};
    const r2 = evaluateWechatTrigger(plain, { group: groupCfg({ enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 5 }),
      rng: () => value, now: t, state: st });
    ok(r2.wake === false && r2.reason === 'free_chat_missed' && JSON.stringify(st) === '{}', `rng 脏值 ${String(value)} 按不中处理且不写 state`);
  }
  // 不传 state：按空历史评估、命中但无法跨调用记住（文档约定）
  r = evaluateWechatTrigger(plain, { group: groupCfg({ enabled: true, chance: 1, cooldownSec: 30, maxRepliesPerMinute: 1 }), rng: () => 0, now: t });
  ok(r.wake === true && r.reason === 'free_chat', '不传 state 也可判定（无跨调用冷却记忆）');
  // evaluateWechatInbound 会把 state 传下去；黑名单/未授权时不调用 rng
  const cfg = normalizeWechatConfig({
    allow: { private: [], groups: ['10001@chatroom'] }, deny: { users: ['wxid_bad'] },
    group: { names: [], aliases: [], freeChat: { enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 5 } },
  });
  const throwRng = () => { throw new Error('未授权/禁用时不应掷骰'); };
  let res = evaluateWechatInbound(cfg, { chatType: 'group', chatId: '99999@chatroom', senderId: 'wxid_friend', text: '你好' }, { rng: throwRng, now: t });
  ok(res.wake === false && res.reason === 'not_whitelisted', '非白名单群：自由插话概率再高也不醒');
  res = evaluateWechatInbound(cfg, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_bad', text: '你好' }, { rng: throwRng, now: t });
  ok(res.wake === false && res.reason === 'denied', '黑名单用户：自由插话概率再高也不醒');
  const hitState = {};
  res = evaluateWechatInbound(cfg, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend', text: '今天吃什么' },
    { rng: () => 0, now: t, state: hitState });
  ok(res.wake === true && res.reason === 'free_chat' && res.access.allowed === true && res.mentionedMe === false && res.mentionedName === false && res.quotedMe === false,
    'evaluateWechatInbound 串起准入/名字/触发并返回审计字段');
  eq(hitState, { lastFreeChatAt: t, freeChatTimes: [t] }, 'evaluateWechatInbound 透传 state 并记录命中');
  // 默认配置（自由插话关）：普通群消息不掷骰
  const offCfg = normalizeWechatConfig({ allow: { groups: ['10001@chatroom'] }, group: { names: ['小助手'] } });
  res = evaluateWechatInbound(offCfg, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend', text: '今天吃什么' }, { rng: throwRng, now: t });
  ok(res.wake === false && res.reason === 'free_chat_disabled' && res.code === 'WECHAT_NOT_ADDRESSED', '默认配置：普通群消息不醒且不掷骰');
  res = evaluateWechatInbound(offCfg, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend', text: '小助手在吗' }, { rng: throwRng, now: t });
  ok(res.wake === true && res.reason === 'mention_name' && res.mentionedName === true, '文本叫名字兜底唤醒（helper 的 mentionedMe=false）');
  res = evaluateWechatInbound(offCfg, { chatType: 'group', chatId: '10001@chatroom', senderId: 'wxid_friend', text: '在吗', mentionedMe: true }, { rng: throwRng, now: t });
  ok(res.wake === true && res.reason === 'mention_at' && res.mentionedMe === true, 'native @（mentionedMe=true）优先唤醒');
}

console.log(`✅ test-wechat-policy 通过（${checks} 项断言）`);
