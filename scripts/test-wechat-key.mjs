// @domain config-security,bridge
// 微信会话 key（P73-S1）：独立命名空间 `wechat:<账号>:<private|group>:<对象>` 的构造/解析/拒绝脏键。
// 不能复用 QQ 键，也不做「无账号短键」降级：账号为空时没有唯一会话，必须显式返回空值。
import assert from 'node:assert/strict';
import {
  WECHAT_KEY_PREFIX, SESSION_KEY_RE, isValidWechatSegment, parseSessionKey, makeSessionKey,
  canonicalSessionKey, sessionKind, sessionId, sessionAccount, isPrivateKey, isGroupKey,
} from '../src/wechat/key.js';

let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };

ok(WECHAT_KEY_PREFIX === 'wechat:' && SESSION_KEY_RE instanceof RegExp, '导出独立命名空间前缀与正则');

// 构造与往返
{
  const priv = makeSessionKey('wxid_bot_fixture', 'private', 'wxid_friend_fixture');
  ok(priv === 'wechat:wxid_bot_fixture:private:wxid_friend_fixture', '私聊键格式');
  const group = makeSessionKey('wxid_bot_fixture', 'group', '10001@chatroom');
  ok(group === 'wechat:wxid_bot_fixture:group:10001@chatroom', '群聊键允许 @chatroom 后缀');
  ok(makeSessionKey('12345678', 'private', 'wxid-friend.01+test') === 'wechat:12345678:private:wxid-friend.01+test',
    '自定义微信号允许 _ . + - 与数字开头');
  ok(makeSessionKey(' wxid_bot ', 'group', ' 10001@chatroom ') === 'wechat:wxid_bot:group:10001@chatroom', '首尾空白被 trim');
  ok(makeSessionKey('WxId_Bot', 'private', 'WxId_Friend') === 'wechat:WxId_Bot:private:WxId_Friend', '大小写敏感、不转小写');
  const parsed = parseSessionKey(group);
  assert.deepEqual(parsed, {
    account: 'wxid_bot_fixture', kind: 'group', id: '10001@chatroom',
    key: 'wechat:wxid_bot_fixture:group:10001@chatroom',
  });
  checks += 1;
  ok(canonicalSessionKey(`  ${priv}  `) === priv, 'canonical 接受首尾空白并返回标准键');
  ok(sessionKind(priv) === 'private' && sessionKind(group) === 'group', 'sessionKind');
  ok(sessionId(priv) === 'wxid_friend_fixture' && sessionAccount(group) === 'wxid_bot_fixture', 'sessionId/sessionAccount');
  ok(isPrivateKey(priv) && !isGroupKey(priv) && isGroupKey(group) && !isPrivateKey(group), 'isPrivateKey/isGroupKey');
}

// 非法：明确返回 '' / null / ''，不猜、不兼容旧键
{
  const invalidKeys = [
    '', '   ', null, undefined, 42, {},
    'private:wxid_friend', 'group:10001@chatroom', // 旧短键 / 无命名空间
    'qq:2714529612:private:123', 'wxid_bot:private:wxid_friend',
    'wechat:wxid_bot:private:', 'wechat::private:wxid_friend', 'wechat:wxid_bot:channel:wxid_friend',
    'wechat:wxid_bot:private:wxid:a', 'wechat:wxid_bot:private:a b', 'wechat:wxid bot:private:wxid_a',
    'wechat:wxid_bot:private:张三', 'wechat:wxid_bot:private:wxid_a:extra',
    `wechat:wxid_bot:private:${'a'.repeat(129)}`,
  ];
  for (const raw of invalidKeys) {
    ok(parseSessionKey(raw) === null, `非法键解析为 null：${String(raw).slice(0, 60)}`);
    ok(canonicalSessionKey(raw) === null, `非法键 canonical 为 null：${String(raw).slice(0, 60)}`);
    ok(sessionKind(raw) === '' && sessionId(raw) === '' && sessionAccount(raw) === '', `非法键各取值为空：${String(raw).slice(0, 60)}`);
    ok(!isPrivateKey(raw) && !isGroupKey(raw), `非法键不是任何会话类型：${String(raw).slice(0, 60)}`);
  }
  ok(makeSessionKey('', 'private', 'wxid_friend') === '', '空账号不退回短键，返回空串');
  ok(makeSessionKey('wxid_bot', 'channel', 'x') === '', '未知会话类型返回空串');
  ok(makeSessionKey('wxid_bot', 'private', '') === '', '空对象返回空串');
  ok(makeSessionKey('wxid:bot', 'private', 'wxid_friend') === '', '账号含冒号返回空串（防键注入）');
  ok(makeSessionKey('wxid_bot', 'private', 'wxid friend') === '', '对象含空白返回空串');
  ok(makeSessionKey('wxid_bot', 'private', '张三') === '', '非 ASCII 对象不在键允许字符集内');
  ok(makeSessionKey(null, 'private', 'wxid_friend') === '', '非字符串账号返回空串');
  ok(makeSessionKey('wxid_bot', 'private', `wxid_${'a'.repeat(123)}`) !== '', '对象 id 总长 128 在限内');
  ok(makeSessionKey('wxid_bot', 'private', `wxid_${'a'.repeat(124)}`) === '', '对象 id 总长 129 超限');
  ok(makeSessionKey('a'.repeat(128), 'private', 'b'.repeat(128)) === `wechat:${'a'.repeat(128)}:private:${'b'.repeat(128)}`, '128 字符单段是上限内合法');
  ok(makeSessionKey('a'.repeat(129), 'private', 'b') === '', '129 字符单段超限');
  ok(isValidWechatSegment('wxid_a') && isValidWechatSegment('10001@chatroom') && isValidWechatSegment('wxid-a.b+c'),
    'isValidWechatSegment 合法样例');
  ok(!isValidWechatSegment('') && !isValidWechatSegment('@x') && !isValidWechatSegment('a:b') && !isValidWechatSegment(5),
    'isValidWechatSegment 拒绝空/@开头/冒号/非字符串');
}

console.log(`✅ test-wechat-key 通过（${checks} 项断言）`);
