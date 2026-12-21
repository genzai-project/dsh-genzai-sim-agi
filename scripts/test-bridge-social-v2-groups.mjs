// P13-R2：群列表/成员/历史只读路由（fake SnowLuma HTTP；不连真 QQ、不启桥接）。
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSocialV2GroupReadRoutes } from '../src/bridge/routes/social-v2-groups.js';

const received = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += String(chunk); });
  req.on('end', () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    received.push({ url: req.url, body, token: req.headers.authorization || '' });
    const send = (code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/get_group_list') {
      send(200, { status: 'ok', retcode: 0, data: [
        { group_id: 100001, group_name: '家族群' },
        { group_id: 100002, group_name: '测试群' },
        { group_id: 999999, group_name: '不在白名单' },
      ] });
      return;
    }
    if (req.url === '/get_group_member_list') {
      if (Number(body.group_id) === 100002) { send(404, { status: 'failed', retcode: 404, wording: 'not implemented' }); return; }
      send(200, { status: 'ok', retcode: 0, data: Array.from({ length: 205 }, (_, i) => ({
        user_id: 2000 + i, nickname: `成员${i}`, card: i === 0 ? '群主' : '', role: i === 0 ? 'owner' : 'member',
      })) });
      return;
    }
    if (req.url === '/get_group_msg_history') {
      if (Number(body.group_id) === 100002) { send(404, { status: 'failed', retcode: 404, wording: 'unsupported action' }); return; }
      send(200, { status: 'ok', retcode: 0, data: { messages: [
        { message_id: 11, time: 1763000000, sender: { user_id: 2000, nickname: '成员0', card: '群主' }, raw_message: '[CQ:image,file=a.jpg] 晚上好' },
        { message_id: 12, time: 1763000060, sender: { user_id: 2001, nickname: '成员1', card: '' }, message: [{ type: 'text', data: { text: '在的' } }] },
        { message_id: 13, time: 1763000120, sender: { user_id: 2002, nickname: '长名字' }, raw_message: '超长'.repeat(200) },
      ] } });
      return;
    }
    send(404, { status: 'failed', retcode: 404, wording: 'unknown action' });
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const allowed = new Set(['group:100001', 'group:100002']);
const routes = createSocialV2GroupReadRoutes({
  getCfg: () => ({ snowluma: { httpUrl: `http://127.0.0.1:${port}`, accessToken: 'snow-token' } }),
  readBody: async () => routes._body,
  log: () => {},
  agentTokenOk: (key, token) => token === 'good-token' && allowed.has(key),
  v2SessionAllowed: (key) => allowed.has(key),
  isSessionAllowed: (key) => allowed.has(key),
});

async function call(handler, body, headers = {}) {
  routes._body = body;
  let out = null;
  let status = 0;
  await handler({ headers }, {}, new URL('http://x/api'), (payload, code = 200) => { out = payload; status = code; });
  return { status, body: out };
}

let passed = 0;
let failed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failed += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  // 鉴权
  ok((await call(routes.groupList, {})).status === 400, '缺 key → 400');
  ok((await call(routes.groupList, { key: 'group:100001' })).status === 401, '缺会话令牌 → 401');
  ok((await call(routes.groupList, { key: 'group:100001' }, { 'x-agent-token': 'bad' })).status === 403, '错令牌 → 403');
  ok((await call(routes.groupList, { key: 'group:999999' }, { 'x-agent-token': 'good-token' })).status === 403, '跨会话/非白名单 → 403');

  // 列表：只回允许的群
  const list = await call(routes.groupList, { key: 'group:100001' }, { 'x-agent-token': 'good-token' });
  ok(list.status === 200 && list.body.ok === true, '列表 200');
  ok(list.body.groups.length === 2 && !list.body.groups.some((g) => g.groupId === '999999'), '列表只回白名单群', JSON.stringify(list.body.groups));
  ok(list.body.total === 3 && list.body.truncated === true, '列表能说明总数/截断');
  ok(received.find((r) => r.url === '/get_group_list')?.token === 'Bearer snow-token', '调 SnowLuma 带 accessToken');

  // 成员：白名单、上限、默认 200
  ok((await call(routes.groupMembers, { key: 'group:100001', groupId: '999999' }, { 'x-agent-token': 'good-token' })).status === 403, '成员：非白名单群 403');
  ok((await call(routes.groupMembers, { key: 'group:100001', groupId: 'abc' }, { 'x-agent-token': 'good-token' })).status === 400, '成员：非法群号 400');
  const members = await call(routes.groupMembers, { key: 'group:100001', groupId: '100001' }, { 'x-agent-token': 'good-token' });
  ok(members.status === 200 && members.body.members.length === 200, '成员：默认上限 200', String(members.body?.members?.length));
  ok(members.body.total === 205 && members.body.truncated === true, '成员：说明总数/截断');
  ok(members.body.members[0].card === '群主' && members.body.members[0].role === 'owner', '成员：群名片/角色保留');
  const five = await call(routes.groupMembers, { key: 'group:100001', groupId: '100001', limit: 5 }, { 'x-agent-token': 'good-token' });
  ok(five.body.members.length === 5, '成员：limit 生效');

  // 历史：映射、CQ 清理、截断、messageSeq 透传
  const history = await call(routes.groupHistory, { key: 'group:100001', groupId: '100001', messageSeq: 99 }, { 'x-agent-token': 'good-token' });
  ok(history.status === 200 && history.body.messages.length === 3, '历史：返回 3 条');
  ok(history.body.messages[0].text === '[媒体] 晚上好', '历史：CQ 码换成占位', history.body.messages[0].text);
  ok(history.body.messages[1].text === '在的', '历史：message 段拼文本');
  ok(history.body.messages[2].text.length <= 201, '历史：长文截断', String(history.body.messages[2].text.length));
  ok(received.find((r) => r.url === '/get_group_msg_history')?.body?.message_seq === 99, '历史：messageSeq 透传');
  ok(history.body.messages[0].nickname === '群主', '历史：群名片优先');

  // 历史不支持：200 + 可读 code（不把模型骗成成功）
  const unsupported = await call(routes.groupHistory, { key: 'group:100002', groupId: '100002' }, { 'x-agent-token': 'good-token' });
  ok(unsupported.status === 200 && unsupported.body.ok === false && unsupported.body.code === 'GROUP_API_UNSUPPORTED', '历史不支持 → 200 + GROUP_API_UNSUPPORTED');
  ok(String(unsupported.body.hint || '').includes('qq_read'), '历史不支持时给替代方案');

  // SnowLuma 挂掉：502 GROUP_API_FAILED
  await new Promise((resolve) => server.close(resolve));
  const down = await call(routes.groupList, { key: 'group:100001' }, { 'x-agent-token': 'good-token' });
  ok(down.status === 502 && down.body.code === 'GROUP_API_FAILED', 'SnowLuma 不可达 → 502 GROUP_API_FAILED');
} finally {
  try { server.close(); } catch {}
}

if (failed) {
  console.error(`\n❌ test-bridge-social-v2-groups 失败 ${failed} 项`);
  process.exit(1);
}
console.log(`\n🎉 test-bridge-social-v2-groups 通过（${passed} 项）`);
assert.ok(true);
