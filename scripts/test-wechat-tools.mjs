// @domain config-security,bridge
// P73-S4 R10/R12：微信 7 个核心工具、会话令牌、scope 注册、/api/wechat/tool 网关（回环+会话令牌，不需控制台令牌）、
// 三名单/跨账号/敏感拦截、mock helper happy path、FEATURE_DISABLED 诚实处理、审计不含正文/令牌。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService, WECHAT_CORE_TOOL_NAMES, WECHAT_RICH_TOOL_NAMES, WECHAT_ALL_TOOL_NAMES } from '../src/bridge/wechat/tool-service.js';
import { createWechatToolRoutes } from '../src/bridge/wechat/tool-routes.js';
import { createWechatSessionTokenStore, issueWechatSessionToken, verifyWechatSessionToken, revokeWechatSessionToken, WECHAT_TOKEN_RE } from '../src/wechat/session-tokens.js';
import { readJsonFile } from '../src/bridge/wechat/file-store.js';
import { normalizeErrorResponse, ERROR_CODES } from '../src/wechat/protocol.js';
import { mcpToolInScope, TOOL_GENERATION } from '../src/tool-scope.js';
import { registerWechatTools, callWechatGateway, WECHAT_MCP_SEND_TIMEOUT_MS, WECHAT_MCP_MEDIA_TIMEOUT_MS } from '../src/mcp-wechat-tools.js';
import { createWechatHelperClient } from '../src/wechat/helper-client.js';
import { createBridgeRouteTable } from '../src/bridge/route-table.js';
import { createConsoleRequestHandler } from '../src/bridge/console-server.js';
import { sendJsonResponse, readJsonBody } from '../src/bridge/http-kit.js';
import { isAllowedHost, isSameOrigin, tokenMatches, SECURITY_HEADERS } from '../src/bridge/http-security.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const STRANGER = 'wxid_stranger_fixture';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_FRIEND = `wechat:${ACCOUNT}:private:${FRIEND}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;
const CFG = { admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [] } };

let checks = 0;
const ok = (cond, label, extra = '') => {
  checks += 1;
  if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`);
};
const eq = (a, b, label) => {
  checks += 1;
  assert.deepEqual(a, b, label);
};
const throwsFails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}: ok 应 false`);
  assert.equal(result.code, code, `${label}: code`);
  assert.equal(typeof result.error, 'string', `${label}: error 字符串`);
  assert.equal(typeof result.hint, 'string', `${label}: hint 字符串`);
  assert.equal(normalizeErrorResponse(result).ok, true, `${label}: 失败对象符合协议形状`);
};

const tempDirs = [];
const helpers = [];
const servers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function writeHelperState(dir, helper) {
  const wechatDir = path.join(dir, 'wechat');
  fs.mkdirSync(wechatDir, { recursive: true });
  const file = path.join(wechatDir, 'helper.json');
  fs.writeFileSync(file, JSON.stringify({
    host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid,
    version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true,
  }, null, 2), { mode: 0o600 });
  return file;
}
async function makeEnv(helperOptions = {}, prefix = 'tools') {
  const dir = tempDir(prefix);
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, ...helperOptions });
  helpers.push(helper);
  writeHelperState(dir, helper);
  return { dir, helper };
}

try {
  // ── 1. scope / MCP 注册 / token-missing / 网关调用不带管理员令牌 ─────────────
  eq(WECHAT_CORE_TOOL_NAMES.length, 8, '核心工具 8 个（P74-S5 R14 含 wx_wait_for_messages）');
  eq([...WECHAT_CORE_TOOL_NAMES].sort().join(','),
    'wx_get_chat_members,wx_get_history,wx_list_chats,wx_mark_read,wx_reply,wx_send_message,wx_status,wx_wait_for_messages', '核心工具名单逐名（P74-S5 R14 含 wx_wait_for_messages）');
  eq(WECHAT_RICH_TOOL_NAMES.length, 11, 'S6 富媒体/语音/朋友圈工具 11 个（全部已注册）');
  eq([...WECHAT_ALL_TOOL_NAMES].sort().join(','), [
    'wx_collect_sticker', 'wx_comment_moment', 'wx_get_chat_members', 'wx_get_history', 'wx_get_message_images',
    'wx_like_moment', 'wx_list_chats', 'wx_list_moments', 'wx_list_stickers', 'wx_mark_read', 'wx_publish_moment',
    'wx_reply', 'wx_send_image', 'wx_send_message', 'wx_send_sticker', 'wx_send_voice', 'wx_status', 'wx_transcribe_voice', 'wx_wait_for_messages',
  ].join(','), '19 个 wx_* 工具名单逐名（P74-S5 R14 新增 wx_wait_for_messages）');
eq(TOOL_GENERATION, 17, 'P80-S6 工具面：TOOL_GENERATION 17（第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
  for (const name of WECHAT_ALL_TOOL_NAMES) {
    ok(mcpToolInScope('wechat', name) === true, `wechat scope 放行 ${name}`);
    for (const scope of ['main', 'qq', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
      eq(mcpToolInScope(scope, name), false, `${scope} scope 不注册 ${name}`);
    }
  }
  const fakeServer = () => {
    const tools = new Map();
    return { tools, tool(name, description, shape, handler) { tools.set(name, { name, description, shape, handler }); } };
  };
  const wxServer = fakeServer();
  const reg = registerWechatTools(wxServer, { toolScope: 'wechat', inScope: (n) => mcpToolInScope('wechat', n) });
  eq(reg.registered.length, 19, 'wechat scope 注册全部 19 个工具（8 核心 + 11 富媒体/语音/朋友圈）');
  eq([...wxServer.tools.keys()].sort().join(','), [...WECHAT_ALL_TOOL_NAMES].sort().join(','), '注册的工具名 = 18 个 wx_* 工具');
  for (const name of WECHAT_ALL_TOOL_NAMES) {
    const t = wxServer.tools.get(name);
    ok(t && t.shape && t.shape.token, `${name} schema 带 token`);
    ok(String(t.shape.token.description || '').includes('把唤醒提示里的【会话令牌】原样传入'), `${name} token 描述写清原样传入`);
  }
  ok(wxServer.tools.get('wx_send_message').shape.chatKey && !wxServer.tools.get('wx_reply').shape.chatKey,
    'wx_send_message 必填 chatKey；wx_reply 不接受 chatKey 参数');
  ok(wxServer.tools.get('wx_reply').shape.bubbles && wxServer.tools.get('wx_get_history').shape.before, 'reply 有 bubbles / history 有 before');
  // S8 真机缺陷 A：模型可见 schema/描述必须明确「当前真实微信暂不支持引用发送，不要传 quoteMessageId；仅协议预留」
  for (const name of ['wx_reply', 'wx_send_message']) {
    const tool = wxServer.tools.get(name);
    const qDesc = String(tool.shape.quoteMessageId?.description || '');
    const toolDesc = String(tool.description || '');
    ok(Boolean(tool.shape.quoteMessageId), `${name} 仍保留 quoteMessageId 协议预留参数（不静默删除/不静默丢弃）`);
    for (const needle of ['仅协议预留', '暂不支持引用发送', '不要传', 'WECHAT_FEATURE_DISABLED']) {
      ok(qDesc.includes(needle), `${name}.quoteMessageId 描述写明「${needle}」`);
    }
    ok(toolDesc.includes('暂不支持引用发送') && toolDesc.includes('不要传 quoteMessageId'), `${name} 工具描述明确不要传 quoteMessageId`);
  }
  {
    // quoteMessageId 仍原样经网关转发（不静默丢弃）；真实适配层收到后如实 FEATURE_DISABLED
    let capturedBody = null;
    const echoFetch = async (url, init) => { capturedBody = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ ok: false, code: 'WECHAT_FEATURE_DISABLED' }) }; };
    const out = await callWechatGateway('wx_reply', { text: 'x', quoteMessageId: 'q-1' }, {
      token: 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', bridgeBaseUrl: 'http://127.0.0.1:3100', fetchImpl: echoFetch,
    });
    ok(capturedBody?.tool === 'wx_reply' && capturedBody?.args?.quoteMessageId === 'q-1', 'quoteMessageId 仍原样转发给桥接（不静默丢弃参数）');
    ok(out.ok === false && out.code === 'WECHAT_FEATURE_DISABLED', '网关如实透传 WECHAT_FEATURE_DISABLED（不放宽）');
  }
  for (const scope of ['main', 'qq', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    const s = fakeServer();
    const r = registerWechatTools(s, { toolScope: scope, inScope: (n) => mcpToolInScope(scope, n) });
    eq(r.registered.length, 0, `${scope} scope 不注册任何 wx_*`);
    eq(s.tools.size, 0, `${scope} scope 的 MCP server 看不到 wx_*`);
  }
  const missing = await wxServer.tools.get('wx_status').handler({});
  ok(missing.isError === true, '缺 token 返回 isError:true');
  const missingBody = JSON.parse(missing.content[0].text);
  eq(missingBody.code, 'WECHAT_TOKEN_INVALID', '缺 token 错误码');
  ok(missingBody.error.includes('缺少【会话令牌】'), '缺 token 给可照做的提示');

  // callWechatGateway 不携带管理员令牌，只带会话令牌头；token 不进 body。
  {
    let captured = null;
    const fakeFetch = async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200, json: async () => ({ ok: true, marker: 'gw' }) };
    };
    const data = await callWechatGateway('wx_status', { token: 'should-not-forward', foo: 'bar' }, {
      token: 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', bridgeBaseUrl: 'http://127.0.0.1:3100', fetchImpl: fakeFetch,
    });
    eq(data.marker, 'gw', 'callWechatGateway 返回网关 body');
    eq(captured.url, 'http://127.0.0.1:3100/api/wechat/tool', '网关 URL');
    eq(captured.init.headers['x-wechat-session-token'], 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', '会话令牌走专用头');
    ok(!('x-console-token' in captured.init.headers) && !('x-agent-token' in captured.init.headers),
      'MCP 网关调用不带 x-console-token/x-agent-token');
    const sentBody = JSON.parse(captured.init.body);
    eq(sentBody.tool, 'wx_status', '网关 body.tool');
    ok(!('token' in sentBody.args), 'token 不放进 body.args');
    eq(sentBody.args.foo, 'bar', '其它参数正常透传');
  }
  {
    const down = await callWechatGateway('wx_status', {}, {
      token: 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', bridgeBaseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
    });
    throwsFails(down, 'WECHAT_BRIDGE_UNAVAILABLE', '桥接未运行 → 可读错误');
    const timeoutErr = new Error('timed out'); timeoutErr.name = 'TimeoutError';
    const sendUnknown = await callWechatGateway('wx_reply', { text: 'x' }, {
      token: 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', bridgeBaseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => { throw timeoutErr; },
    });
    throwsFails(sendUnknown, 'WECHAT_SEND_UNKNOWN', 'MCP 侧发送超时 → 不盲报成功');
    ok(sendUnknown.hint.includes('不要重复'), '发送超时 hint 提醒不要重复发送');
  }
  {
    // S8 阶段2C：MCP→桥接 的发送类总超时必须覆盖整批气泡（旧默认 90000ms 会在 helper 仍正常发送时提前 Abort）
    // S8 阶段2D：会取回入站媒体文件的只读工具（可能驱动界面下载图片）用 150s，其它只读仍 30s
    eq(WECHAT_MCP_SEND_TIMEOUT_MS, 725000, 'MCP 发送总超时常量 725000ms');
    eq(WECHAT_MCP_MEDIA_TIMEOUT_MS, 150000, 'MCP 媒体获取工具总超时常量 150000ms');
    const seen = [];
    const origTimeout = AbortSignal.timeout;
    const origDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
    AbortSignal.timeout = (ms) => { seen.push(ms); return origTimeout.call(AbortSignal, 25); };
    try {
      const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
      const common = { token: 'wxs_test_token_abcdefghijklmnopqrstuvwxyz0123456789', bridgeBaseUrl: 'http://127.0.0.1:3100', fetchImpl: fakeFetch };
      await callWechatGateway('wx_reply', { text: 'x' }, common);
      await callWechatGateway('wx_send_message', { chatKey: 'k', text: 'x' }, common);
      await callWechatGateway('wx_status', {}, common);
      await callWechatGateway('wx_reply', { text: 'x' }, { ...common, sendTimeoutMs: 12345 });
      await callWechatGateway('wx_reply', { text: 'x' }, { ...common, timeoutMs: 5432 });
      await callWechatGateway('wx_get_message_images', { msgId: 'm', mediaId: 'f' }, common);
      await callWechatGateway('wx_collect_sticker', { msgId: 'm', mediaId: 'f' }, common);
      await callWechatGateway('wx_transcribe_voice', { msgId: 'm', mediaId: 'f' }, common);
      await callWechatGateway('wx_get_message_images', { msgId: 'm', mediaId: 'f' }, { ...common, mediaTimeoutMs: 23456 });
      await callWechatGateway('wx_get_message_images', { msgId: 'm', mediaId: 'f' }, { ...common, sendTimeoutMs: 12345 });
      await callWechatGateway('wx_get_history', {}, common);
    } finally {
      if (origDesc) Object.defineProperty(AbortSignal, 'timeout', origDesc);
      else AbortSignal.timeout = origTimeout;
    }
    eq(seen[0], 725000, 'wx_reply 默认 MCP 网关超时 725s（不是 90s）');
    eq(seen[1], 725000, 'wx_send_message 默认 MCP 网关超时 725s');
    eq(seen[2], 30000, '只读工具默认超时仍 30s');
    eq(seen[3], 12345, '显式 sendTimeoutMs 仍可覆盖（测试注入小超时用）');
    eq(seen[4], 5432, '显式 timeoutMs 仍优先（兼容旧调用）');
    eq(seen[5], 150000, 'wx_get_message_images 默认 150s（覆盖 helper 界面拉取原件）');
    eq(seen[6], 150000, 'wx_collect_sticker 默认 150s');
    eq(seen[7], 150000, 'wx_transcribe_voice 默认 150s');
    eq(seen[8], 23456, '显式 mediaTimeoutMs 可覆盖');
    eq(seen[9], 150000, 'sendTimeoutMs 不影响媒体工具默认值');
    eq(seen[10], 30000, '不取媒体的只读工具（wx_get_history）仍 30s');
  }
  {
    const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-wechat-tools.js'), 'utf8');
    ok(!mcpSource.includes('readConsoleToken') && !mcpSource.includes("'x-console-token'") && !mcpSource.includes('"x-console-token"'),
      'MCP 微信模块不读取控制台令牌、不发控制台令牌头');
    const mainSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    ok(mainSource.includes('registerWechatTools(server') && mainSource.includes("import('./mcp-wechat-tools.js')"),
      'mcp-snowluma-safe 接入 registerWechatTools');
  }

  // ── 2. 会话令牌存储：签发/校验/吊销/过期/同会话重签作废旧令牌/0600 ─────────────
  {
    const dir = tempDir('tokens');
    let clock = 1_800_000_000_000;
    const store = createWechatSessionTokenStore({ dataRoot: dir, now: () => clock });
    const issued = store.issueWechatSessionToken({ key: KEY_OWNER, characterId: 'genzai', account: ACCOUNT });
    ok(issued.ok === true && WECHAT_TOKEN_RE.test(issued.token), '签发令牌格式 wxs_ + 随机串');
    eq(issued.record.key, KEY_OWNER, '令牌记录 key');
    eq(issued.record.account, ACCOUNT, '令牌记录 account');
    eq(issued.record.chatType, 'private', '令牌记录 chatType');
    eq(issued.record.chatId, OWNER, '令牌记录 chatId');
    eq(issued.record.characterId, 'genzai', '令牌记录 characterId');
    eq(issued.record.issuedAt, clock, '令牌记录 issuedAt');
    ok(issued.record.expiresAt > clock, '令牌带过期时间');
    const fileRead = readJsonFile(store.file, null);
    ok(fileRead.exists && fileRead.value.tokens.length === 1 && fileRead.value.tokens[0].token === issued.token,
      '令牌落盘到 state/wechat-tool-tokens.json');
    if (process.platform !== 'win32') {
      eq(fs.statSync(store.file).mode & 0o777, 0o600, '令牌文件权限 0600（POSIX）');
    }
    eq(store.verifyWechatSessionToken(issued.token, { touch: false }).record.lastUsedAt, undefined, 'touch:false 不写 lastUsedAt');
    eq(store.verifyWechatSessionToken(issued.token).ok, true, '签发后可校验');
    eq(store.verifyWechatSessionToken(issued.token).record.lastUsedAt, clock, '校验记录 lastUsedAt');
    for (const bad of ['', 'not-a-token', 'wxs_short', null, 123, 'wxs_' + 'a'.repeat(39) + '!']) {
      throwsFails(store.verifyWechatSessionToken(bad), 'WECHAT_TOKEN_INVALID', `坏/缺令牌 ${String(bad).slice(0, 12)}`);
    }
    throwsFails(store.verifyWechatSessionToken('wxs_' + 'a'.repeat(43)), 'WECHAT_TOKEN_INVALID', '伪造令牌');
    // 同会话重签：旧令牌立即失效，只保留一把当前令牌。
    const reissued = store.issueWechatSessionToken({ key: KEY_OWNER });
    ok(reissued.ok === true && reissued.token !== issued.token, '同会话重签生成新令牌');
    throwsFails(store.verifyWechatSessionToken(issued.token), 'WECHAT_TOKEN_INVALID', '重签后旧令牌失效');
    eq(store.verifyWechatSessionToken(reissued.token).ok, true, '重签后的新令牌有效');
    eq(store.list().filter((r) => r.key === KEY_OWNER).length, 1, '每个会话只保留一把当前令牌');
    // 不同会话各自一把；跨会话令牌就是另一把，不能互相回复。
    const friendToken = store.issueWechatSessionToken({ key: KEY_FRIEND });
    const groupToken = store.issueWechatSessionToken({ key: KEY_GROUP });
    eq(store.verifyWechatSessionToken(friendToken.token).record.key, KEY_FRIEND, '私聊令牌绑定私聊 key');
    eq(store.verifyWechatSessionToken(groupToken.token).record.key, KEY_GROUP, '群令牌绑定群 key');
    eq(store.revokeWechatSessionToken(friendToken.token).revoked, 1, '按令牌吊销 1 条');
    throwsFails(store.verifyWechatSessionToken(friendToken.token), 'WECHAT_TOKEN_INVALID', '吊销后的令牌失效');
    eq(store.revokeWechatSessionToken({ key: KEY_GROUP }).revoked, 1, '按 key 吊销');
    throwsFails(store.verifyWechatSessionToken(groupToken.token), 'WECHAT_TOKEN_INVALID', '按 key 吊销后失效');
    // 过期：时钟推进后返回 WECHAT_TOKEN_EXPIRED（不是笼统 invalid）。
    const short = store.issueWechatSessionToken({ key: KEY_FRIEND, ttlMs: 1000 });
    clock += 1001;
    throwsFails(store.verifyWechatSessionToken(short.token), 'WECHAT_TOKEN_EXPIRED', '过期令牌');
    eq(store.list().some((r) => r.token === short.token), false, '过期令牌被清理');
    // 非法 key / 账号不一致拒签。
    throwsFails(store.issueWechatSessionToken({ key: 'private:123' }), 'WECHAT_INVALID_CHAT', '非法 key 不签发');
    throwsFails(store.issueWechatSessionToken({ key: KEY_OWNER, account: 'other_account' }), 'WECHAT_ACCOUNT_MISMATCH', 'key 账号与 account 不一致不签发');
    // 顶层便捷 API（option.dataRoot 注入）。
    const top = issueWechatSessionToken({ key: KEY_GROUP }, { dataRoot: dir });
    ok(top.ok === true && verifyWechatSessionToken(top.token, { dataRoot: dir }).ok === true, '顶层 issue/verify API 可用');
    eq(revokeWechatSessionToken(top.token, { dataRoot: dir }).revoked, 1, '顶层 revoke API 可用');
    // 损坏的令牌文件 fail-closed（不抛未捕获异常）。
    const dirBad = tempDir('tokens-bad');
    fs.mkdirSync(path.join(dirBad, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dirBad, 'state', 'wechat-tool-tokens.json'), '{bad', 'utf8');
    const badStore = createWechatSessionTokenStore({ dataRoot: dirBad });
    throwsFails(badStore.verifyWechatSessionToken('wxs_' + 'b'.repeat(43)), 'WECHAT_STORAGE_ERROR', '损坏的令牌存储 fail-closed');
    throwsFails(badStore.issueWechatSessionToken({ key: KEY_OWNER }), 'WECHAT_STORAGE_ERROR', '损坏的令牌存储不签发');
  }

  // ── 3. 7 个核心工具 happy path + 越权 + 账号/三名单边界 ─────────────────────
  {
    const env = await makeEnv({
      chats: [{ chatId: STRANGER, chatType: 'private', name: '陌生人', unreadCount: 5 }],
    }, 'happy');
    let wechatConfig = JSON.parse(JSON.stringify(CFG));
    let clock = 1_900_000_000_000;
    const sleeps = [];
    const service = createWechatToolService({
      dataRoot: env.dir,
      getWechatConfig: () => wechatConfig,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); },
      random: () => 0.5,
      helperOptions: { healthTimeoutMs: 1000, timeoutMs: 2500, sendTimeoutMs: 3000 },
    });
    const issueOwner = service.issueWechatSessionToken({ key: KEY_OWNER, characterId: 'genzai' });
    ok(issueOwner.ok === true, '服务层签发当前会话令牌');
    const token = issueOwner.token;
    const call = (name, args = {}) => service.callTool({ name, token, args });
    const otherAccountToken = service.issueWechatSessionToken({ key: `wechat:wxid_other_account:private:${OWNER}` }).token;
    // helper 客户端：只允许回环地址；错误 helper 令牌如实 401。
    const badHostClient = createWechatHelperClient({ baseUrl: 'http://192.168.1.10:12345', token: 'x', healthTimeoutMs: 200 });
    throwsFails(await badHostClient.health(), 'WECHAT_HELPER_NOT_RUNNING', 'helper 客户端拒绝非回环 baseUrl');
    const wrongTokenClient = createWechatHelperClient({ baseUrl: env.helper.url, token: 'wrong-token', healthTimeoutMs: 300 });
    throwsFails(await wrongTokenClient.health(), 'WECHAT_UNAUTHORIZED', 'helper 客户端错误令牌映射 401 UNAUTHORIZED');

    // wx_status
    const status = await call('wx_status');
    ok(status.ok === true && status.tool === 'wx_status', 'wx_status happy path');
    eq(status.bridge.gateway, '/api/wechat/tool', 'wx_status 报桥接网关');
    eq(status.helper.loggedIn, true, 'wx_status loggedIn');
    eq(status.helper.account.id, ACCOUNT, 'wx_status 账号');
    eq(status.ready, true, 'wx_status ready');
    eq(status.helper.simulated, true, 'wx_status 如实标 simulated');
    ok(!JSON.stringify(status).includes(token), 'wx_status 结果不含令牌');
    // 跨账号令牌不能读/发本账号：helper 当前账号与令牌账号不一致 → ACCOUNT_MISMATCH。
    throwsFails(await service.callTool({ name: 'wx_status', token: otherAccountToken, args: {} }), 'WECHAT_ACCOUNT_MISMATCH', '跨账号 status 被拒');
    throwsFails(await service.callTool({ name: 'wx_list_chats', token: otherAccountToken, args: {} }), 'WECHAT_ACCOUNT_MISMATCH', '跨账号读列表被拒');
    // 未登录：status 如实报未就绪（不是假成功），读类工具明确 NOT_LOGGED_IN。
    env.helper.setHealth({ loggedIn: false, account: null });
    const loggedOutStatus = await call('wx_status');
    ok(loggedOutStatus.ok === true && loggedOutStatus.loggedIn === false && loggedOutStatus.ready === false, '未登录时 wx_status 如实报未就绪');
    throwsFails(await call('wx_list_chats'), 'WECHAT_NOT_LOGGED_IN', '未登录读会话列表被拒');
    env.helper.setHealth({ loggedIn: true, account: { id: ACCOUNT, name: '小助手（夹具）' } });

    // wx_list_chats：只留管理员/白名单，不返回陌生人
    const listed = await call('wx_list_chats');
    ok(listed.ok === true && listed.tool === 'wx_list_chats', 'wx_list_chats happy path');
    const keys = listed.chats.map((c) => c.chatKey).sort();
    eq(keys, [KEY_GROUP, KEY_OWNER, KEY_FRIEND].sort(), '列表只留管理员/白名单会话（过滤陌生人）');
    eq(listed.chats.find((c) => c.chatKey === KEY_OWNER).accessReason, 'admin', '管理员私聊 reason=admin');
    eq(listed.chats.find((c) => c.chatKey === KEY_GROUP).unreadCount, 3, '列表带未读数');
    eq(listed.chats.find((c) => c.chatKey === KEY_GROUP).name, '测试群', '列表带会话名称');
    ok(!listed.chats.some((c) => c.chatId === STRANGER), '陌生人会话不返回给模型');
    ok(!JSON.stringify(listed).includes(token), '列表结果不含令牌');

    // wx_get_history：默认当前会话；归一字段；分页；越权/跨账号/黑名单
    const hist = await call('wx_get_history');
    ok(hist.ok === true && hist.tool === 'wx_get_history' && hist.chatKey === KEY_OWNER, '默认读当前令牌会话历史');
    eq(hist.messages.length, 2, '主人私聊历史 2 条');
    const normalizedKeys = ['chatId', 'chatType', 'media', 'mentionedMe', 'msgId', 'quote', 'quotedMe', 'senderId', 'senderName', 'text', 'timestamp'];
    for (const m of hist.messages) eq(Object.keys(m).sort(), normalizedKeys, '历史消息经 normalizeInboundMessage 固定形状');
    ok(hist.messages.every((m) => m.chatId === OWNER && m.chatType === 'private'), '历史只含所请求会话的入站消息');
    eq(hist.nextBefore, hist.messages[0].msgId, 'nextBefore 指向最早一条供翻页');
    const histGroup = await call('wx_get_history', { chatKey: KEY_GROUP, limit: 2 });
    ok(histGroup.ok === true && histGroup.chatId === GROUP && histGroup.messages.length === 2 && histGroup.hasMore === true, '群历史分页 limit=2');
    ok(histGroup.messages.every((m) => m.chatId === GROUP && m.chatType === 'group'), '群历史消息 chatId 正确');
    const older = await call('wx_get_history', { chatKey: KEY_GROUP, limit: 2, before: histGroup.nextBefore });
    ok(older.ok === true && older.messages.length === 2 && older.hasMore === false, 'before 翻页拿到更早的 2 条且 hasMore=false');
    ok(new Set([...histGroup.messages, ...older.messages].map((m) => m.msgId)).size === 4, '翻页不重复消息 id（共 4 条）');
    throwsFails(await call('wx_get_history', { limit: 0 }), 'WECHAT_INVALID_REQUEST', 'limit=0 拒');
    throwsFails(await call('wx_get_history', { limit: 101 }), 'WECHAT_INVALID_REQUEST', 'limit=101 拒');
    throwsFails(await call('wx_get_history', { chatKey: `wechat:${ACCOUNT}:private:${STRANGER}` }), 'WECHAT_NOT_WHITELISTED', '读非白名单会话被拒');
    throwsFails(await call('wx_get_history', { chatKey: `wechat:wxid_other_account:private:${OWNER}` }), 'WECHAT_ACCOUNT_MISMATCH', '读跨账号会话被拒');
    throwsFails(await call('wx_get_history', { chatKey: 'not-a-wechat-key' }), 'WECHAT_INVALID_CHAT', '非法 chatKey 被拒');
    // 黑名单最优先（管理员被列黑名单也拒）
    wechatConfig = { ...wechatConfig, deny: { users: [OWNER] } };
    throwsFails(await call('wx_get_history'), 'WECHAT_BLACKLISTED', '管理员在黑名单 → 历史被拒');
    const listBlack = await call('wx_list_chats');
    ok(listBlack.ok === true && !listBlack.chats.some((c) => c.chatKey === KEY_OWNER), '黑名单会话从列表过滤');
    wechatConfig = JSON.parse(JSON.stringify(CFG));

    // wx_get_chat_members：群成员/备注名；私聊如实报错；未知群 404
    const members = await call('wx_get_chat_members', { chatKey: KEY_GROUP });
    ok(members.ok === true && members.tool === 'wx_get_chat_members' && members.members.length === 2, '群成员 happy path');
    const friendMember = members.members.find((m) => m.userId === FRIEND);
    ok(friendMember && friendMember.name === '朋友' && friendMember.alias === 'friend' && friendMember.isAdmin === true, '成员带备注名/管理员标记');
    throwsFails(await call('wx_get_chat_members', { chatKey: KEY_FRIEND }), 'WECHAT_INVALID_CHAT', '私聊查成员如实报错（INVALID_CHAT）');
    throwsFails(await call('wx_get_chat_members', { chatKey: `wechat:${ACCOUNT}:group:99999@chatroom` }), 'WECHAT_NOT_WHITELISTED', '非白名单群查成员被拒');
    wechatConfig.allow.groups = [...wechatConfig.allow.groups, '99999@chatroom'];
    throwsFails(await call('wx_get_chat_members', { chatKey: `wechat:${ACCOUNT}:group:99999@chatroom` }), 'WECHAT_NOT_FOUND', '白名单但不存在的群 → NOT_FOUND');
    wechatConfig.allow.groups = [...CFG.allow.groups];

    // wx_mark_read：S3 默认 FEATURE_DISABLED 如实返回；mock 开启后成功
    const disabledRead = await call('wx_mark_read', { upToMessageId: 'wxmsg-fixture-0001' });
    throwsFails(disabledRead, 'WECHAT_FEATURE_DISABLED', '默认 markRead 未开放 → FEATURE_DISABLED');
    ok(disabledRead.marked !== true, 'FEATURE_DISABLED 不假报已读');
    eq(env.helper.state.readMarkers.length, 0, '未开放时没有假写已读');
    env.helper.state.markRead = true;
    const readOk = await call('wx_mark_read', { upToMessageId: 'wxmsg-fixture-0001' });
    ok(readOk.ok === true && readOk.marked === true, 'markRead 开启后成功');
    eq(env.helper.state.readMarkers[0].chatId, OWNER, 'markRead 打进正确会话');
    eq(env.helper.state.readMarkers[0].upToMessageId, 'wxmsg-fixture-0001', 'markRead 带 upToMessageId');
    throwsFails(await call('wx_mark_read', { chatKey: `wechat:${ACCOUNT}:private:${STRANGER}` }), 'WECHAT_NOT_WHITELISTED', 'mark_read 非白名单拒');

    // wx_reply：只发令牌会话；默认 bg-window；显式 bubbles + 引用只挂第一条
    const beforeSent = env.helper.getSent().length;
    const reply1 = await call('wx_reply', { text: '你好' });
    ok(reply1.ok === true && reply1.tool === 'wx_reply' && reply1.chatKey === KEY_OWNER, 'wx_reply happy path');
    eq(reply1.sent, 1, 'wx_reply sent=1');
    eq(reply1.failed, 0, 'wx_reply failed=0');
    eq(reply1.bubbles, 1, 'wx_reply bubbles=1');
    eq(reply1.channel, 'bg-window', 'wx_reply 返回通道');
    eq(reply1.foregroundTouched, false, 'wx_reply 返回 foregroundTouched');
    eq(reply1.messageIds.length, 1, 'wx_reply 返回 messageIds');
    ok(reply1.results[0].clientMsgId && reply1.results[0].messageId, '结果含每条气泡 clientMsgId/messageId');
    eq(env.helper.getSent().length, beforeSent + 1, 'helper 真的收到了 1 条发送');
    eq(env.helper.getSent().at(-1).chatId, OWNER, 'wx_reply 只发令牌绑定会话');
    eq(env.helper.getSent().at(-1).text, '你好', 'wx_reply 文本原样');
    ok(!JSON.stringify(reply1).includes(token), 'wx_reply 结果不含令牌');
    const friendToken = service.issueWechatSessionToken({ key: KEY_FRIEND }).token;
    const friendReply = await service.callTool({ name: 'wx_reply', token: friendToken, args: { text: '给朋友' } });
    ok(friendReply.ok === true && friendReply.chatKey === KEY_FRIEND, '另一会话令牌的 wx_reply 只回它绑定的会话');
    eq(env.helper.getSent().at(-1).chatId, FRIEND, '朋友令牌的回复发到朋友私聊，不会串到当前会话');
    const afterReply1 = env.helper.getSent().length;
    const crossed = await call('wx_reply', { chatKey: KEY_FRIEND, text: '不该发出' });
    throwsFails(crossed, 'WECHAT_INVALID_REQUEST', 'wx_reply 传其它会话 chatKey 被拒');
    eq(env.helper.getSent().length, afterReply1, '跨会话 wx_reply 没有发出任何东西');
    const reply2 = await call('wx_reply', { text: '被 bubbles 覆盖的 text', bubbles: ['第一句。第二句。', '第二条'], quoteMessageId: 'wxmsg-fixture-0001' });
    ok(reply2.ok === true && reply2.source === 'explicit' && reply2.bubbles === 2 && reply2.sent === 2, '显式 bubbles 优先 + 2 条都成功');
    eq(reply2.messageIds.length, 2, '两条 messageIds');
    eq(sleeps.length >= 1, true, '两条气泡之间有节奏 sleep（注入）');
    ok(sleeps.every((ms) => ms >= 800 && ms <= 2200), '节奏在配置 min/maxIntervalMs 内');
    const two = env.helper.getSent().slice(-2);
    eq(two.map((s) => s.text), ['第一句。第二句。', '第二条'], '显式 bubbles 顺序与内容不改写');
    eq(two[0].quoteMessageId, 'wxmsg-fixture-0001', '引用只挂第一条');
    eq(two[1].quoteMessageId, null, '第二条不带引用');
    ok(reply2.results.every((r) => r.clientMsgId && r.messageId), '每条气泡独立幂等键/messageId');
    ok(new Set(reply2.results.map((r) => r.clientMsgId)).size === 2, '每条气泡 clientMsgId 不同');
    const replyBad = await call('wx_reply', { bubbles: [] });
    throwsFails(replyBad, 'WECHAT_EMPTY_REPLY', '空 bubbles 拒发');
    const replyBad2 = await call('wx_reply', { bubbles: ['一', '二', '三', '四', '五'] });
    throwsFails(replyBad2, 'WECHAT_TOO_MANY_BUBBLES', '显式超过 maxBubbles=4 拒发且不截断');
    const replyLong = await call('wx_reply', { bubbles: ['长'.repeat(181)] });
    throwsFails(replyLong, 'WECHAT_BUBBLE_TOO_LONG', '显式单条超 180 字拒发');
    const beforeSensitive = env.helper.getSent().length;
    const sens = await call('wx_reply', { text: '文件在 C:\\Users\\me\\secret.txt' });
    throwsFails(sens, 'WECHAT_SENSITIVE_BLOCKED', '本机 Windows 路径被拦');
    const sens2 = await call('wx_reply', { text: '配置是 api_key=sk-abcdef1234567890' });
    throwsFails(sens2, 'WECHAT_SENSITIVE_BLOCKED', '凭据赋值被拦');
    eq(env.helper.getSent().length, beforeSensitive, '敏感内容整批未发送');

    // wx_send_message：显式 chatKey；群/私聊白名单/管理员/黑名单/跨账号
    clock += 61_000; // 让本地滑动窗口过期，避免把后续断言误伤成限频
    const groupSend = await call('wx_send_message', { chatKey: KEY_GROUP, text: '群消息' });
    ok(groupSend.ok === true && groupSend.chatKey === KEY_GROUP && groupSend.sent === 1, 'wx_send_message 发白名单群');
    eq(env.helper.getSent().at(-1).chatId, GROUP, '群发送目标正确');
    throwsFails(await call('wx_send_message', { text: '缺 key' }), 'WECHAT_INVALID_REQUEST', 'wx_send_message 缺 chatKey 拒');
    throwsFails(await call('wx_send_message', { chatKey: `wechat:${ACCOUNT}:private:${STRANGER}`, text: 'x' }), 'WECHAT_NOT_WHITELISTED', 'wx_send_message 非白名单拒');
    throwsFails(await call('wx_send_message', { chatKey: `wechat:wxid_other_account:private:${OWNER}`, text: 'x' }), 'WECHAT_ACCOUNT_MISMATCH', 'wx_send_message 跨账号拒');
    // 黑名单优先（白名单好友也会被拒）
    wechatConfig.deny.users = [FRIEND];
    const beforeDenied = env.helper.getSent().length;
    throwsFails(await call('wx_send_message', { chatKey: KEY_FRIEND, text: '黑名单' }), 'WECHAT_BLACKLISTED', '黑名单好友被拒');
    eq(env.helper.getSent().length, beforeDenied, '黑名单好友被拒时没有发出任何东西');
    const ownerWhileFriendDenied = await call('wx_reply', { text: '黑名单只影响该用户' });
    ok(ownerWhileFriendDenied.ok === true, '好友在黑名单不影响 owner 私聊（黑名单按对象匹配）');
    eq(env.helper.getSent().length, beforeDenied + 1, '只有 owner 的回复发出');
    wechatConfig.deny.users = [];
    // 管理员私聊豁免（不在 allow.private 也允许）；管理员不绕过群白名单。
    wechatConfig = { admin: [OWNER], allow: { private: [], groups: [] }, deny: { users: [] } };
    clock += 61_000;
    const adminSend = await call('wx_send_message', { chatKey: KEY_OWNER, text: '管理员私聊豁免' });
    ok(adminSend.ok === true, '管理员私聊豁免白名单');
    throwsFails(await call('wx_send_message', { chatKey: KEY_GROUP, text: '管理员不绕过群白名单' }), 'WECHAT_NOT_WHITELISTED', '管理员不绕过群白名单');
    wechatConfig = { admin: [OWNER, GROUP], allow: { private: [], groups: [] }, deny: { users: [] } };
    throwsFails(await call('wx_send_message', { chatKey: KEY_GROUP, text: '群 id 塞进 admin 也不行' }), 'WECHAT_NOT_WHITELISTED', '群 id 放 admin 不能代替 allow.groups');
    wechatConfig = { admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [GROUP] } };
    throwsFails(await call('wx_send_message', { chatKey: KEY_GROUP, text: '黑名单群' }), 'WECHAT_BLACKLISTED', '黑名单群即使白名单也拒');
    wechatConfig = JSON.parse(JSON.stringify(CFG));

    // outbox 元数据不含正文/令牌；成功终态后 payload 清空
    const outboxText = fs.readFileSync(path.join(env.dir, 'wechat', 'outbox.json'), 'utf8');
    ok(!outboxText.includes('第一句') && !outboxText.includes('群消息') && !outboxText.includes('你好'), 'outbox.json 不含正文');
    ok(!outboxText.includes(token), 'outbox.json 不含令牌');
    const payloadState = JSON.parse(fs.readFileSync(path.join(env.dir, 'wechat', 'outbox-payloads.json'), 'utf8'));
    ok(Object.keys(payloadState.payloads || {}).length === 0, '终态后 outbox payload 已清空（正常发送路径）');

    // 审计：每次工具/发送/拦截都有记录；字段白名单；绝不含正文/令牌/完整 wxid/会话 key
    const auditFile = path.join(env.dir, 'wechat', 'audit.jsonl');
    const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    ok(auditLines.length >= 20, '审计记录了足够多的工具/拦截/发送条目');
    const allowedAuditKeys = ['action', 'at', 'attempt', 'bubbles', 'channel', 'code', 'failed', 'foregroundTouched', 'ok', 'retry', 'sent', 'session', 'source', 'ts'];
    for (const line of auditLines) eq(Object.keys(line).sort(), allowedAuditKeys, '审计行只含白名单字段');
    const allAudit = JSON.stringify(auditLines);
    for (const secret of [token, '你好', '给朋友', '第一句', '第二条', '群消息', '管理员私聊豁免', OWNER, FRIEND, GROUP, KEY_OWNER, KEY_FRIEND]) {
      ok(!allAudit.includes(secret), `审计不含敏感内容/正文/完整 id（${secret.slice(0, 6)}…）`);
    }
    ok(auditLines.some((l) => l.source === 'wx_reply' && l.ok === true), '审计有 wx_reply 成功记录');
    ok(auditLines.some((l) => l.source === 'wx_reply' && l.code === 'WECHAT_SENSITIVE_BLOCKED'), '审计有敏感拦截记录');
    ok(auditLines.some((l) => l.source === 'wx_send_message' && l.code === 'WECHAT_NOT_WHITELISTED'), '审计有白名单拦截记录');
    ok(auditLines.every((l) => l.session === '' || /^[0-9a-f]{16}$/.test(l.session)), '审计会话只记 16 位摘要');
    // 令牌文件权限（POSIX 可检验时）与内容：令牌存储与审计分开
    if (process.platform !== 'win32') eq(fs.statSync(auditFile).mode & 0o777, 0o600, '审计文件权限 0600（POSIX）');

    // helper 不可达：wx_status 如实返回错误码；MCP 工具（桥接）也带 hint
    const downDir = tempDir('helper-down');
    const downService = createWechatToolService({ dataRoot: downDir, getWechatConfig: () => CFG, helperOptions: { healthTimeoutMs: 200, timeoutMs: 300, sendTimeoutMs: 300 } });
    const downIssue = downService.issueWechatSessionToken({ key: KEY_OWNER });
    const downStatus = await downService.callTool({ name: 'wx_status', token: downIssue.token, args: {} });
    throwsFails(downStatus, 'WECHAT_HELPER_NOT_RUNNING', 'helper.json 缺失 → wx_status 如实报 HELPER_NOT_RUNNING');
    ok(downStatus.bridge && downStatus.bridge.ok === true, 'helper 挂了仍能报桥接侧状态');
    const downReply = await downService.callTool({ name: 'wx_reply', token: downIssue.token, args: { text: '离线' } });
    throwsFails(downReply, 'WECHAT_HELPER_NOT_RUNNING', 'helper 未运行 → wx_reply 报 HELPER_NOT_RUNNING');
    ok(downReply.retryScheduled === true && downReply.sent === 0, 'helper 未运行的可安全重试失败进入 outbox retry_wait，不谎报 sent');
  }

  // ── 4. 桥接 HTTP 网关：回环+会话令牌，不需要控制台令牌；其它路由鉴权不放松 ─────────
  {
    const env = await makeEnv({}, 'gateway');
    let clock = 1_950_000_000_000;
    const wechatRoutes = createWechatToolRoutes({
      dataRoot: env.dir, getWechatConfig: () => CFG, readBody: readJsonBody, log: () => {},
      now: () => clock, sleep: async () => {}, helperOptions: { healthTimeoutMs: 1000, timeoutMs: 2500, sendTimeoutMs: 3000 },
    });
    const token = wechatRoutes.service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const bridgeRoutes = createBridgeRouteTable([{ method: 'POST', path: '/api/wechat/tool', handler: wechatRoutes.tool }]);
    const adminConsoleToken = 'admin-console-token-1234567890';
    let server = null;
    const handler = createConsoleRequestHandler({
      getConsoleToken: () => adminConsoleToken,
      getPort: () => (server?.address()?.port || 0),
      getServer: () => server,
      getCfg: () => ({ dsh: { baseUrl: 'http://127.0.0.1:1' }, allow: { groups: [], private: [] } }),
      getSocialV2: () => ({ paused: false, conversations: new Map() }),
      getCurrentMode: () => 'reserved2',
      getDshReady: () => true,
      getOwnerAudit: () => ({ health: {}, readTail: () => [], path: 'x' }),
      getStickerStoreWritable: () => true,
      closureStatus: () => ({}),
      agentTokenOk: () => false,
      isLiveAgentToken: () => false,
      isAllowedHost, isSameOrigin, tokenMatches,
      sendJsonResponse, readJsonBody,
      log: () => {}, SECURITY_HEADERS, fs, path, ROOT,
      bridgeRoutes,
      getSocialV2State: () => ({}),
      assessClosureV2: () => ({}),
      closureConfigV2: () => ({ enabled: false }),
      readActivityTail: () => [],
      readRoleState: () => ({ role: null }),
      snowlumaHealthSnapshot: () => ({}),
      wakeGuardSnapshot: () => ({}),
    });
    server = http.createServer(handler);
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const post = async (body, headers = {}) => {
      const res = await fetch(`${base}/api/wechat/tool`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      let json = null; try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    };
    let r = await post({ tool: 'wx_status', args: {} }, { 'x-wechat-session-token': token });
    eq(r.status, 200, '网关：无控制台令牌但有会话令牌 → 200');
    ok(r.body.ok === true && r.body.tool === 'wx_status', '网关 wx_status 成功');
    r = await post({ tool: 'wx_status', args: {} });
    eq(r.status, 401, '网关：缺会话令牌 → 401（即使没带控制台令牌）');
    eq(r.body.code, 'WECHAT_TOKEN_INVALID', '缺令牌错误码');
    r = await post({ tool: 'wx_status', args: {} }, { 'x-wechat-session-token': token, 'x-console-token': adminConsoleToken, 'x-agent-call': '1' });
    ok(r.status === 200 && r.body.ok === true, '带控制台令牌也不会破坏会话令牌鉴权（忽略控制台身份）');
    r = await post({ tool: 'wx_status', args: {} }, { 'x-console-token': adminConsoleToken });
    eq(r.status, 401, '只拿控制台令牌、没有会话令牌仍被网关拒');
    r = await post({ tool: 'wx_reply', args: { text: 'x' } }, { 'x-wechat-session-token': 'wxs_' + 'f'.repeat(43) });
    eq(r.status, 401, '伪造会话令牌 → 401');
    r = await post('{bad-json', { 'x-wechat-session-token': token });
    eq(r.status, 400, '坏 JSON → 400');
    // 其它路由仍需控制台令牌：/api/status 无令牌 401，有令牌 200。
    let res = await fetch(`${base}/api/status`);
    eq(res.status, 401, '其它路由（/api/status）仍要求控制台令牌');
    res = await fetch(`${base}/api/status`, { headers: { 'x-console-token': adminConsoleToken } });
    eq(res.status, 200, '其它路由带控制台令牌正常');
    // 非回环来源：直接调用 handler、伪造 remoteAddress → 403。
    let capturedStatus = 0; let capturedBody = null;
    await handler(
      { method: 'POST', url: '/api/wechat/tool', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' }, socket: { remoteAddress: '10.1.2.3' } },
      { writeHead(s) { capturedStatus = s; }, end(b) { capturedBody = JSON.parse(b); } },
    );
    eq(capturedStatus, 403, '非回环来源被网关拒绝');
    eq(capturedBody.code, 'WECHAT_UNAUTHORIZED', '非回环错误码');
    // MCP 注册的工具 handler 通过真实 HTTP 网关 + 真实 mock helper 走通
    const mcp = fakeServer();
    registerWechatTools(mcp, { toolScope: 'wechat', getBridgeBaseUrl: () => base, getConfig: () => ({ consolePort: port }) });
    const mcpStatus = await mcp.tools.get('wx_status').handler({ token });
    ok(mcpStatus.isError !== true, 'MCP→HTTP 网关→服务→mock helper：wx_status 成功');
    const mcpStatusBody = JSON.parse(mcpStatus.content[0].text);
    ok(mcpStatusBody.ok === true && mcpStatusBody.helper.loggedIn === true, 'MCP 结果含登录就绪');
    const mcpReply = await mcp.tools.get('wx_reply').handler({ token, text: '网关回复' });
    ok(mcpReply.isError !== true, 'MCP→HTTP 网关 wx_reply 成功');
    eq(JSON.parse(mcpReply.content[0].text).sent, 1, '网关 wx_reply sent=1');
    eq(env.helper.getSent().at(-1).text, '网关回复', 'helper 收到经网关的发送');
    ok(!mcpReply.content[0].text.includes(token), 'MCP 返回文本不含令牌');
  }

  // ── 5. 所有新增错误码都在 ERROR_CODES 里 ──────────────────────────────────
  for (const code of ['WECHAT_TOKEN_INVALID', 'WECHAT_TOKEN_EXPIRED', 'WECHAT_ACCOUNT_MISMATCH', 'WECHAT_SENSITIVE_BLOCKED',
    'WECHAT_OUTBOX_FULL', 'WECHAT_OUTBOX_EXPIRED', 'WECHAT_BATCH_ABORTED', 'WECHAT_STORAGE_ERROR', 'WECHAT_INVALID_TOOL', 'WECHAT_BRIDGE_UNAVAILABLE']) {
    eq(ERROR_CODES[code], code, `ERROR_CODES 含 ${code}`);
  }

  console.log(`\n✅ test-wechat-tools 通过（${checks} 项断言）`);
} catch (error) {
  console.error(`\n❌ test-wechat-tools 失败（已执行 ${checks} 项断言）：${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  for (const server of servers) { try { await new Promise((resolve) => server.close(resolve)); } catch { /* ignore */ } }
  for (const helper of helpers) { try { await helper.stop(); } catch { /* ignore */ } }
  for (const dir of tempDirs) {
    try {
      const resolved = path.resolve(dir);
      const tmpBase = path.resolve(os.tmpdir()) + path.sep;
      if (resolved.startsWith(tmpBase) && path.basename(resolved).startsWith('genzai-s4-')) fs.rmSync(resolved, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}
