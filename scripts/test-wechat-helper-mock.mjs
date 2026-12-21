// @domain config-security,bridge
// P73-S3：Node 侧可脚本化 mock 小助手（scripts/fixtures/wechat/mock-helper.mjs）的契约测试。
// 用 S1 的 normalizeInboundMessage/normalizeSendResult/normalizeHelperHealth/normalizeErrorResponse
// 校验 mock 的每条响应；覆盖鉴权、健康/版本闸、游标与自消息过滤、媒体受管、发送脚本与幂等、
// 进行中 409、账号/版本/登录/窗口闸、FEATURE_DISABLED、朋友圈读取/互动脚本、CLI 状态文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMockHelper, MOCK_HELPER_VERSION, validateSendBody } from './fixtures/wechat/mock-helper.mjs';
import {
  normalizeInboundMessage, normalizeSendResult, normalizeHelperHealth, normalizeErrorResponse, validateSendRequest,
  ERROR_CODES,
} from '../src/wechat/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = path.join(ROOT, 'scripts', 'fixtures', 'wechat', 'mock-helper.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wechat-mock-test-'));
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };
function fails(result, code, label) {
  checks += 1;
  assert.equal(result.ok, false, `${label}: 应失败`);
  assert.equal(result.code, code, `${label}: code`);
  assert.equal(typeof result.error, 'string', `${label}: error`);
  assert.equal(typeof result.hint, 'string', `${label}: hint`);
  const norm = normalizeErrorResponse(result);
  assert.equal(norm.ok, true, `${label}: 失败对象不符合协议错误形状`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SEND = 'wxid_owner_fixture';
const GROUP = '10001@chatroom';
const cid = (n) => `wcm-mock-000${String(n).padStart(3, '0')}`;
const textBody = (over = {}) => ({ chatId: SEND, chatType: 'private', clientMsgId: cid(1), text: '你好', ...over });

async function req(helper, method, pathname, { body, rawBody, token = helper.token } = {}) {
  const headers = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) payload = rawBody;
  else if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(helper.url + pathname, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { __raw: text }; }
  return { status: res.status, body: json };
}

async function withHelper(options, fn) {
  const helper = await createMockHelper(options);
  try { return await fn(helper); } finally { await helper.stop(); }
}

// ── 1. 鉴权 + 健康 ────────────────────────────────────────────────────────────
await withHelper({}, async (helper) => {
  ok(helper.url.startsWith('http://127.0.0.1:'), '只绑 127.0.0.1');
  ok(typeof helper.token === 'string' && helper.token.length >= 32, '默认随机令牌长度足够');
  for (const target of ['/health', '/v1/chats', '/v1/moments', '/v1/send/text', `/v1/chats/${SEND}/messages`]) {
    for (const headers of [{}, { authorization: 'Bearer wrong-token' }, { authorization: `Basic ${helper.token}` }, { authorization: 'Bearer' }]) {
      const res = await fetch(helper.url + target, { method: target === '/v1/send/text' ? 'POST' : 'GET', headers, body: target === '/v1/send/text' ? '{}' : undefined });
      checks += 1;
      assert.equal(res.status, 401, `${target} 无/错令牌应 401`);
      const body = await res.json();
      fails(body, 'WECHAT_UNAUTHORIZED', `${target} 401`);
    }
  }
  let r = await req(helper, 'GET', '/health');
  eq(r.status, 200, 'health 200');
  eq(r.body.ok, true, 'health ok');
  eq(r.body.protocolVersion, 1, 'protocolVersion');
  eq(r.body.wechatVersion, '4.2.0.53', 'wechatVersion');
  eq(r.body.helperVersion, MOCK_HELPER_VERSION, 'helperVersion mock 标识');
  eq(r.body.adapter, 'mock', 'adapter=mock');
  eq(r.body.simulated, true, 'simulated=true');
  ok(normalizeHelperHealth(r.body).ok === true, 'mock health 通过 S1 normalizeHelperHealth');
  eq(normalizeHelperHealth(r.body).health.account.id, 'wxid_bot_fixture', 'account id');
  // 错误方法 / 未知路径 / 非 JSON
  r = await req(helper, 'POST', '/health', { body: {} });
  eq(r.status, 405, 'POST /health 405');
  fails(r.body, 'WECHAT_INVALID_REQUEST', '405');
  r = await req(helper, 'GET', '/v1/nope');
  eq(r.status, 404, '未知路径 404');
  fails(r.body, 'WECHAT_NOT_FOUND', '404');
  r = await req(helper, 'POST', '/v1/send/text', { rawBody: '{bad' });
  eq(r.status, 400, '坏 JSON 400');
  fails(r.body, 'WECHAT_INVALID_SEND_REQUEST', '坏 JSON');
  r = await req(helper, 'POST', '/v1/moments/like', { rawBody: '[1]' });
  eq(r.status, 400, '数组 body 400');
  fails(r.body, 'WECHAT_INVALID_REQUEST', '数组 body');
});

// ── 2. 会话 / 消息游标 / 去重 / 自消息过滤 / 历史翻页 ──────────────────────────
await withHelper({}, async (helper) => {
  let r = await req(helper, 'GET', '/v1/chats');
  eq(r.status, 200, 'chats 200');
  ok(r.body.chats.some((c) => c.chatId === SEND && c.chatType === 'private' && c.name === '主人'), '默认有主人私聊');
  ok(r.body.chats.some((c) => c.chatId === GROUP && c.chatType === 'group'), '默认有测试群');
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages`);
  eq(r.status, 200, 'messages 200');
  eq(r.body.messages.map((m) => m.msgId), ['wxmsg-fixture-0001', 'wxmsg-fixture-0006'], '初始页为最近一页升序');
  for (const m of r.body.messages) ok(normalizeInboundMessage(m).ok === true, `入站消息 ${m.msgId} 通过 S1 归一`);
  ok(typeof r.body.nextCursor === 'string' && r.body.nextCursor.length > 0, 'nextCursor 是不透明字符串');
  eq(r.body.hasMore, false, '两条以内 hasMore=false');
  const cursor0 = r.body.nextCursor;
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=${encodeURIComponent(cursor0)}`);
  eq(r.body.messages, [], '无新消息返回空');
  eq(r.body.nextCursor, cursor0, '无新消息 nextCursor 不变');
  helper.pushMessage(SEND, normalizeInboundMessage({ msgId: 'mock-new-0001', chatId: SEND, chatType: 'private', senderId: SEND, senderName: '主人', text: '一', timestamp: 1800000009000 }).message);
  helper.pushMessage(SEND, { msgId: 'mock-self-0001', chatId: SEND, chatType: 'private', senderId: 'wxid_bot_fixture', senderName: '我', text: '自己', timestamp: 1800000009500 }, { fromSelf: true });
  helper.pushMessage(SEND, { msgId: 'mock-new-0002', chatId: SEND, chatType: 'private', senderId: SEND, senderName: '主人', text: '二', timestamp: 1800000010000, mentionedMe: false, quote: null, quotedMe: false, media: [] });
  helper.pushMessage(SEND, { msgId: 'mock-new-0002', chatId: SEND, chatType: 'private', senderId: SEND, senderName: '主人', text: '重复', timestamp: 1800000010001, mentionedMe: false, quote: null, quotedMe: false, media: [] });
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=${encodeURIComponent(cursor0)}`);
  eq(r.body.messages.map((m) => m.msgId), ['mock-new-0001', 'mock-new-0002'], '增量只返回新入站（排除自己发的、按 msgId 去重）');
  ok(r.body.nextCursor !== cursor0, 'nextCursor 前进');
  const cursor1 = r.body.nextCursor;
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=${encodeURIComponent(cursor1)}`);
  eq(r.body.messages, [], '再轮询为空');
  eq(r.body.nextCursor, cursor1, '游标保持');
  // 历史翻页
  r = await req(helper, 'GET', `/v1/chats/${GROUP}/messages?limit=2`);
  eq(r.body.messages.map((m) => m.msgId), ['wxmsg-fixture-0004', 'wxmsg-fixture-0005'], '群最近 2 条');
  eq(r.body.hasMore, true, '还有更早');
  r = await req(helper, 'GET', `/v1/chats/${GROUP}/messages?before=${encodeURIComponent(r.body.messages[0].msgId)}&limit=2`);
  eq(r.body.messages.map((m) => m.msgId), ['wxmsg-fixture-0002', 'wxmsg-fixture-0003'], 'before 翻到更早一页');
  eq(r.body.hasMore, false, '没有更早了');
  eq(r.body.nextCursor, null, '历史模式 nextCursor=null');
  r = await req(helper, 'GET', `/v1/chats/${GROUP}/messages?before=wxmsg-nope`);
  eq(r.status, 404, '不存在 before 404');
  fails(r.body, 'WECHAT_NOT_FOUND', 'before 404');
  // 边界
  r = await req(helper, 'GET', `/v1/chats/${GROUP}/messages?limit=0`);
  eq(r.body.messages.length, 1, 'limit=0 夹紧到 1');
  r = await req(helper, 'GET', `/v1/chats/${GROUP}/messages?limit=abc`);
  eq(r.status, 400, 'limit 非整数 400');
  fails(r.body, 'WECHAT_INVALID_REQUEST', 'limit abc');
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=${encodeURIComponent(cursor1)}&before=wxmsg-fixture-0001`);
  eq(r.status, 400, 'since+before 400');
  fails(r.body, 'WECHAT_INVALID_REQUEST', 'since+before');
  for (const bad of ['garbage', 'mc1.!!!!', 'mc1.eyJ2IjoxLCJpIjo5OTl9']) {
    r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=${encodeURIComponent(bad)}`);
    eq(r.status, 404, `坏游标 ${bad} 404`);
    fails(r.body, 'WECHAT_NOT_FOUND', `坏游标 ${bad}`);
  }
  r = await req(helper, 'GET', `/v1/chats/wxid_nobody/messages`);
  eq(r.status, 404, '未知会话 404');
  r = await req(helper, 'GET', `/v1/chats/${SEND}/messages?since=`);
  eq(r.status, 200, '空 since 等同首次拉取');
  eq(r.body.messages.length, 4, '空 since 等同首次拉取（夹具 2 条 + 注入 2 条）');
  eq(r.body.messages.map((m) => m.msgId), ['wxmsg-fixture-0001', 'wxmsg-fixture-0006', 'mock-new-0001', 'mock-new-0002'], '首次拉取按时间升序');
});

// ── 3. 群成员 + 媒体受管 ──────────────────────────────────────────────────────
await withHelper({ mediaFail: ['media-fixture-0002'] }, async (helper) => {
  let r = await req(helper, 'GET', `/v1/chats/${GROUP}/members`);
  eq(r.status, 200, 'members 200');
  eq(r.body.members.map((m) => m.userId), ['wxid_bot_fixture', 'wxid_friend_fixture'], '成员列表');
  for (const m of r.body.members) ok(typeof m.name === 'string' && typeof m.isAdmin === 'boolean', '成员字段');
  r = await req(helper, 'GET', `/v1/chats/${SEND}/members`);
  eq(r.status, 404, '私聊成员 404');
  fails(r.body, 'WECHAT_NOT_FOUND', '私聊成员');
  r = await req(helper, 'GET', `/v1/messages/wxmsg-fixture-0006/media/media-fixture-0001`);
  eq(r.status, 200, '媒体 200');
  const media = r.body.media;
  eq(media.mediaId, 'media-fixture-0001', 'mediaId');
  eq(media.type, 'image', 'image');
  ok(media.path.startsWith(path.resolve(helper.mediaDir)), 'path 在受管 mediaDir 内');
  eq(media.sizeBytes, fs.statSync(media.path).size, 'sizeBytes 是真实文件大小');
  ok(media.sizeBytes > 0, '不是空文件');
  eq(media.mime, 'image/png', 'mime');
  r = await req(helper, 'GET', `/v1/messages/wxmsg-fixture-0006/media/media-fixture-0002`);
  eq(r.status, 500, '注入的下载失败 500');
  fails(r.body, 'WECHAT_HELPER_ERROR', '媒体下载失败');
  r = await req(helper, 'GET', `/v1/messages/wxmsg-fixture-0006/media/media-nope`);
  eq(r.status, 404, '未知媒体 404');
  fails(r.body, 'WECHAT_NOT_FOUND', '未知媒体');
});

// ── 4. 发送校验 / 脚本化成功失败 / 幂等 / 进行中 ────────────────────────────────
{
  const valid = validateSendRequest({ ...textBody(), kind: 'text' });
  ok(valid.ok === true && validateSendBody('text', textBody()).ok === true, '校验器一致：合法 text');
  for (const bad of [
    { ...textBody(), text: '   ' }, { ...textBody(), text: '字'.repeat(4001) }, { ...textBody(), clientMsgId: 'short' },
    { ...textBody(), chatType: 'friend' }, { ...textBody(), quoteMessageId: 5 },
  ]) {
    const a = validateSendRequest({ ...bad, kind: 'text' });
    const b = validateSendBody('text', bad);
    eq(b.ok, a.ok, 'mock 与 S1 validateSendRequest 对非法 text 一致');
    if (!a.ok) eq(b.body.code, a.code || 'WECHAT_INVALID_SEND_REQUEST', '错误码一致');
  }
  eq(validateSendBody('video', textBody()).ok, false, '未知 kind 被拒');
}
await withHelper({
  sendScript: ['ok-bg-window', 'ok-clipboard-multiple', { ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 150, messageIds: ['wxmsg-out-fixture-0009'] }, 'fail-foreground-denied', 'fail-send-unknown', { ok: true, channel: 'uia', foregroundTouched: true, omitIds: true }, { ok: false, code: 'WECHAT_RATE_LIMITED', error: '太快了', hint: '稍等', retryAfterMs: 1500, channel: 'uia', foregroundTouched: true }, { raise: 'WECHAT_SEND_UNKNOWN', error: 'boom', hint: '先对账' }],
}, async (helper) => {
  // 校验失败不消耗脚本/不记发送
  for (const [kind, body, code] of [
    ['text', textBody({ text: '' }), 'WECHAT_INVALID_SEND_REQUEST'], ['text', textBody({ text: '字'.repeat(4001), clientMsgId: cid(90) }), 'WECHAT_TEXT_TOO_LONG'],
    ['text', textBody({ clientMsgId: 'bad id' }), 'WECHAT_INVALID_SEND_REQUEST'], ['text', textBody({ chatId: 'wxid_nobody' }), 'WECHAT_NOT_FOUND'],
    ['text', textBody({ chatType: 'group' }), 'WECHAT_INVALID_SEND_REQUEST'], ['image', { chatId: SEND, chatType: 'private', clientMsgId: cid(91) }, 'WECHAT_INVALID_SEND_REQUEST'],
    ['voice', { chatId: SEND, chatType: 'private', clientMsgId: cid(92), filePath: 'C:/tmp/a.silk', durationMs: -1 }, 'WECHAT_INVALID_SEND_REQUEST'],
  ]) {
    const r = await req(helper, 'POST', `/v1/send/${kind}`, { body });
    eq(r.status, code === 'WECHAT_NOT_FOUND' ? 404 : 400, `非法请求 ${code}`);
    fails(r.body, code, `非法请求 ${kind}`);
  }
  let r = await req(helper, 'POST', '/v1/send/video', { body: textBody({ clientMsgId: cid(93) }) });
  eq(r.status, 400, '未知发送端点 400');
  fails(r.body, 'WECHAT_INVALID_SEND_REQUEST', '未知发送端点');
  eq(helper.state.sent.length, 0, '校验失败不进发送');

  // 1) 后台成功 + 幂等
  const b1 = textBody({ clientMsgId: cid(1), text: '第一条消息' });
  r = await req(helper, 'POST', '/v1/send/text', { body: b1 });
  eq(r.status, 200, '发送1 200');
  eq(r.body.ok, true, '发送1 ok');
  eq(r.body.channel, 'bg-window', 'bg-window 通道透传');
  eq(r.body.foregroundTouched, false, 'foregroundTouched=false 透传');
  eq(r.body.deduplicated, false, '首次 deduplicated=false');
  eq(r.body.clientMsgId, cid(1), 'clientMsgId 原样带回');
  ok(typeof r.body.messageId === 'string' && r.body.messageId.length > 0, '成功带 messageId');
  ok(Array.isArray(r.body.messageIds) && r.body.messageIds.includes(r.body.messageId), '成功带 messageIds');
  let norm = normalizeSendResult(r.body);
  ok(norm.ok === true && norm.result.ok === true && norm.result.channel === 'bg-window' && norm.result.foregroundTouched === false, '发送1 通过 S1 normalizeSendResult');
  eq(helper.state.sent.length, 1, '真实发送一次');
  eq(helper.state.sent[0].text, '第一条消息', 'mock 记录请求正文供测试断言');
  const firstId = r.body.messageId;
  r = await req(helper, 'POST', '/v1/send/text', { body: b1 });
  eq(r.status, 200, '重复发送 200');
  eq(r.body.messageId, firstId, '重复返回同一 messageId');
  eq(r.body.deduplicated, true, '重复请求 deduplicated=true');
  eq(helper.state.sent.length, 1, '重复不重发');
  r = await req(helper, 'POST', '/v1/send/text', { body: { ...b1, text: '换了内容' } });
  eq(r.status, 409, '同 id 换内容 409');
  fails(r.body, 'WECHAT_INVALID_REQUEST', '同 id 换内容');
  eq(helper.state.sent.length, 1, '换内容被拒不发送');

  // 2) clipboard 通道 + 碰前台
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(2), text: '第二条' }) });
  eq(r.status, 200, '发送2 200');
  eq(r.body.ok, true, '发送2 ok');
  eq(r.body.channel, 'clipboard', 'clipboard 通道来自脚本');
  eq(r.body.foregroundTouched, true, 'clipboard 碰前台');
  eq(normalizeSendResult(r.body).result.foregroundTouched, true, 'normalize 后仍 true');
  eq(helper.state.sent.length, 2, '发送2 真的执行');

  // 3) 发送中：同 id 第二次拿 409 SEND_IN_PROGRESS，完成后拿到同一结果
  const b3 = textBody({ clientMsgId: cid(3), text: '慢发送' });
  const pending = req(helper, 'POST', '/v1/send/text', { body: b3 });
  let waited = 0;
  while (!helper.state.sent.some((s) => s.clientMsgId === cid(3)) && waited < 2000) { await sleep(5); waited += 5; }
  ok(helper.state.sent.some((s) => s.clientMsgId === cid(3)), '慢发送已进入 mock 的发送中状态');
  r = await req(helper, 'POST', '/v1/send/text', { body: b3 });
  eq(r.status, 409, '发送中重复 409');
  fails(r.body, 'WECHAT_SEND_IN_PROGRESS', '发送中重复');
  const done3 = await pending;
  eq(done3.status, 200, '慢发送完成 200');
  eq(done3.body.ok, true, '慢发送 ok');
  eq(done3.body.messageIds, ['wxmsg-out-fixture-0009'], '脚本给的 messageIds 原样透传');
  eq(done3.body.messageId, 'wxmsg-out-fixture-0009', 'messageId 取首个');
  r = await req(helper, 'POST', '/v1/send/text', { body: b3 });
  eq(r.body.deduplicated, true, '完成后重复 deduplicated');
  eq(r.body.messageId, 'wxmsg-out-fixture-0009', '完成后重复同一 messageId');
  eq(helper.state.sent.filter((s) => s.clientMsgId === cid(3)).length, 1, '慢发送只执行一次');

  // 4) 失败结果：确定性失败/未知/缺 id/限频/异常
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(4), text: '被前台拒绝' }) });
  eq(r.status, 200, '发送失败也是 HTTP 200');
  eq(r.body.ok, false, '失败结果 ok=false');
  eq(r.body.code, 'WECHAT_FOREGROUND_DENIED', 'FOREGROUND_DENIED');
  eq(r.body.channel, 'unknown', '失败 channel');
  eq(r.body.foregroundTouched, false, '失败 foregroundTouched');
  norm = normalizeSendResult(r.body);
  ok(norm.ok === true && norm.result.ok === false && norm.result.code === 'WECHAT_FOREGROUND_DENIED', '失败结果通过 S1 normalizeSendResult（外层 ok=true，内层 ok=false）');
  const sentBefore = helper.state.sent.length;
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(4), text: '被前台拒绝' }) });
  eq(r.body.ok, false, '失败结果重放仍是失败');
  eq(r.body.code, 'WECHAT_FOREGROUND_DENIED', '失败结果重放 code 相同');
  eq(r.body.deduplicated, true, '失败结果重放 deduplicated=true');
  eq(helper.state.sent.length, sentBefore, '失败结果重放不再尝试发送');

  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(5), text: '结果未知' }) });
  eq(r.body.ok, false, 'SEND_UNKNOWN 不是成功');
  eq(r.body.code, 'WECHAT_SEND_UNKNOWN', 'SEND_UNKNOWN code');
  eq(r.body.channel, 'bg-window', 'SEND_UNKNOWN 如实带 channel');
  ok(normalizeSendResult(r.body).result.code === 'WECHAT_SEND_UNKNOWN', 'SEND_UNKNOWN 通过 S1 归一');

  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(6), text: '没有 id 的成功' }) });
  eq(r.body.ok, false, '脚本报告成功但没 id：mock 也不谎报成功');
  eq(r.body.code, 'WECHAT_SEND_UNKNOWN', '缺 id → SEND_UNKNOWN');
  ok(normalizeSendResult(r.body).ok === true && normalizeSendResult(r.body).result.ok === false, '缺 id 结果是合法失败结果');

  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(7), text: '限频' }) });
  eq(r.body.ok, false, '限频 ok=false');
  eq(r.body.code, 'WECHAT_RATE_LIMITED', 'RATE_LIMITED');
  eq(r.body.retryAfterMs, 1500, 'retryAfterMs 保留');
  eq(r.body.foregroundTouched, true, '限频时 foregroundTouched 透传');
  eq(normalizeSendResult(r.body).result.retryAfterMs, 1500, 'normalize 保留 retryAfterMs');

  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(8), text: '脚本抛异常' }) });
  eq(r.status, 200, '脚本异常仍是 HTTP 200 结果');
  eq(r.body.ok, false, '脚本异常不报成功');
  eq(r.body.code, 'WECHAT_SEND_UNKNOWN', '脚本异常 → SEND_UNKNOWN');
  eq(r.body.channel, 'unknown', '异常 channel unknown');
  eq(helper.state.sent.length, 8, '8 次真实发送（被校验/幂等/409 挡下的不记）');
  for (const s of helper.state.sent) ok(typeof s.clientMsgId === 'string' && typeof s.chatId === 'string', 'sent 记录形状');
});

// ── 5. 版本 / 登录 / 账号守卫 / 窗口闸（mock 模拟真实 helper 的发送前闸）──────────
await withHelper({ expectedAccount: 'wxid_bot_fixture', sendScript: ['ok-bg-window'] }, async (helper) => {
  helper.setHealth({ wechatVersion: '4.2.1.1' });
  let r = await req(helper, 'GET', '/health');
  eq(normalizeHelperHealth(r.body).code, 'WECHAT_VERSION_UNSUPPORTED', '版本不符：health 归一即拦');
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(11) }) });
  eq(r.status, 200, '版本闸：HTTP 200 发送失败结果');
  eq(r.body.ok, false, '版本闸 ok=false');
  eq(r.body.code, 'WECHAT_VERSION_UNSUPPORTED', 'VERSION_UNSUPPORTED');
  eq(helper.state.sent.length, 0, '版本闸不进入发送');
  helper.setHealth({ wechatVersion: '4.2.0.53', loggedIn: false, account: null });
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(12) }) });
  eq(r.body.code, 'WECHAT_NOT_LOGGED_IN', '未登录 → NOT_LOGGED_IN');
  ok(normalizeHelperHealth((await req(helper, 'GET', '/health')).body).health.loggedIn === false, '未登录 health 合法且 loggedIn=false');
  helper.setHealth({ loggedIn: true, account: { id: 'wxid_other_fixture', name: '别人' } });
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(13) }) });
  eq(r.body.code, 'WECHAT_ACCOUNT_GUARD_REJECTED', '账号不符 → ACCOUNT_GUARD_REJECTED');
  helper.setHealth({ account: { id: 'wxid_bot_fixture', name: '小助手（夹具）' }, windowFound: false });
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(13) }) });
  eq(r.body.code, 'WECHAT_ACCOUNT_GUARD_REJECTED', '同一 clientMsgId 重放守卫失败结果（不偷发）');
  eq(r.body.deduplicated, true, '守卫失败也幂等');
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(14) }) });
  eq(r.body.code, 'WECHAT_WINDOW_NOT_FOUND', '窗口找不到 → WINDOW_NOT_FOUND');
  eq(helper.state.sent.length, 0, '守卫拒绝均未发送');
  helper.setHealth({ windowFound: true });
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(15) }) });
  eq(r.body.ok, true, '全部通过后发送成功');
  eq(helper.state.sent.length, 1, '只发送一次');
  // 降级 health（缺依赖）
  helper.setHealth({ ok: false, code: 'WECHAT_HELPER_ERROR', error: '缺少运行依赖：uiautomation', hint: '安装依赖', loggedIn: false, windowFound: false, account: null });
  r = await req(helper, 'GET', '/health');
  eq(r.status, 200, '降级 health 仍 HTTP 200');
  eq(normalizeHelperHealth(r.body).code, 'WECHAT_HELPER_ERROR', '降级 health → 归一为 HELPER_ERROR');
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(16) }) });
  eq(r.body.code, 'WECHAT_HELPER_ERROR', '降级时发送 → HELPER_ERROR 失败结果');
  eq(helper.state.sent.length, 1, '降级时不发送');
});
await withHelper({ sendScript: ['ok-bg-window', 'ok-bg-window'] }, async (helper) => {
  // 未配置 expectedAccount：mock 不强制账号绑定（真实 helper 未配置时会拒绝；mock 默认宽松，S5 可按需设 expectedAccount）
  helper.setHealth({ loggedIn: true, account: { id: 'wxid_other_fixture', name: '别人' } });
  let r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(21) }) });
  eq(r.body.ok, true, 'mock 未设 expectedAccount 时不校验账号归属');
  helper.setHealth({ account: null });
  r = await req(helper, 'POST', '/v1/send/text', { body: textBody({ clientMsgId: cid(22) }) });
  eq(r.body.code, 'WECHAT_ACCOUNT_GUARD_REJECTED', '已登录但认不出账号（account.id 缺失）仍拒绝');
});

// ── 6. 已读 / 朋友圈读取 / 朋友圈互动（默认关，可脚本开启）─────────────────────
await withHelper({}, async (helper) => {
  let r = await req(helper, 'POST', `/v1/chats/${SEND}/read`, { body: { upToMessageId: 'wxmsg-fixture-0006' } });
  eq(r.status, 409, '默认 read 409');
  fails(r.body, 'WECHAT_FEATURE_DISABLED', 'read 默认');
  r = await req(helper, 'GET', '/v1/moments');
  eq(r.status, 200, '默认 moments 200 空列表');
  eq(r.body.moments, [], '默认无朋友圈');
  eq(r.body.nextCursor, null, '无更多');
  r = await req(helper, 'POST', '/v1/moments/like', { body: { momentId: 'm1', clientMsgId: cid(31) } });
  eq(r.status, 409, '默认 like 409');
  fails(r.body, 'WECHAT_FEATURE_DISABLED', 'like 默认');
  r = await req(helper, 'POST', '/v1/moments/like', { body: { momentId: 'm1' } });
  eq(r.status, 400, '缺 clientMsgId 400');
  fails(r.body, 'WECHAT_INVALID_REQUEST', 'like 缺 clientMsgId');
  r = await req(helper, 'POST', '/v1/moments/comment', { body: { momentId: 'm1', text: '  ', clientMsgId: cid(32) } });
  eq(r.status, 400, '空评论 400');
  r = await req(helper, 'POST', '/v1/moments/publish', { body: { clientMsgId: cid(33) } });
  eq(r.status, 400, '发布为空 400');
});
await withHelper({ moments: [{ momentId: 'm3', authorId: 'a', authorName: '朋友', text: '最新', timestamp: 1800000030000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c0' }, { momentId: 'm2', authorId: 'a', authorName: '朋友', text: '中间', timestamp: 1800000020000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c1' }, { momentId: 'm1', authorId: 'a', authorName: '朋友', text: '最早', timestamp: 1800000010000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c2' }] }, async (helper) => {
  let r = await req(helper, 'GET', '/v1/moments?limit=2');
  eq(r.status, 200, 'moments 200');
  eq(r.body.moments.map((m) => m.momentId), ['m3', 'm2'], 'moments 倒序分页');
  eq(r.body.nextCursor, '2', 'nextCursor');
  r = await req(helper, 'GET', '/v1/moments?before=2&limit=2');
  eq(r.body.moments.map((m) => m.momentId), ['m1'], '第二页');
  eq(r.body.nextCursor, null, '最后一页 nextCursor=null');
  r = await req(helper, 'GET', '/v1/moments?limit=abc');
  eq(r.status, 400, 'limit 非法 400');
  r = await req(helper, 'GET', '/v1/moments?before=99');
  eq(r.status, 404, 'before 越界 404');
  fails(r.body, 'WECHAT_NOT_FOUND', 'before 越界');
});
await withHelper({ momentsEnabled: false, markRead: true, momentActions: true }, async (helper) => {
  let r = await req(helper, 'GET', '/v1/moments');
  eq(r.status, 409, 'momentsEnabled=false → 409');
  fails(r.body, 'WECHAT_FEATURE_DISABLED', 'moments 关闭');
  r = await req(helper, 'POST', `/v1/chats/${SEND}/read`, { body: { upToMessageId: 'wxmsg-fixture-0006' } });
  eq(r.status, 200, 'markRead=true → 200');
  eq(r.body, { ok: true }, 'markRead 返回 {ok:true}');
  eq(helper.state.readMarkers, [{ chatId: SEND, upToMessageId: 'wxmsg-fixture-0006' }], 'markRead 记录');
  const likeBody = { momentId: 'm1', clientMsgId: cid(41) };
  r = await req(helper, 'POST', '/v1/moments/like', { body: likeBody });
  eq(r.status, 200, 'momentActions=true → like 200');
  ok(normalizeErrorResponse({ ok: false, code: 'X' }).ok === false, '错误归一仍工作');
  const norm = normalizeErrorResponse(r.body);
  ok(norm.ok === false, 'like 成功响应不是错误对象');
  eq(r.body.ok, true, 'like ok');
  eq(r.body.liked, true, 'liked=true');
  eq(r.body.channel, 'uia', 'like channel=uia');
  eq(r.body.foregroundTouched, true, 'like 碰前台');
  r = await req(helper, 'POST', '/v1/moments/like', { body: likeBody });
  eq(r.body.deduplicated, true, 'like 幂等重放');
  eq(r.body.liked, true, 'like 幂等结果 ok');
  eq(helper.state.momentActionLog.length, 1, 'like 只执行一次');
  r = await req(helper, 'POST', '/v1/moments/like', { body: { ...likeBody, momentId: 'm2' } });
  eq(r.status, 409, '同 clientMsgId 换目标 409');
  fails(r.body, 'WECHAT_INVALID_REQUEST', 'like 换目标');
  r = await req(helper, 'POST', '/v1/moments/comment', { body: { momentId: 'm1', text: '好耶', clientMsgId: cid(42) } });
  eq(r.status, 200, 'comment 200');
  eq(r.body.ok, true, 'comment ok');
  eq(r.body.momentId, 'm1', 'comment momentId');
  ok(typeof r.body.commentId === 'string' && r.body.commentId.length > 0, 'commentId');
  r = await req(helper, 'POST', '/v1/moments/publish', { body: { text: '今天不错', clientMsgId: cid(43) } });
  eq(r.status, 200, 'publish 200');
  eq(r.body.ok, true, 'publish ok');
  ok(typeof r.body.momentId === 'string' && r.body.momentId.startsWith('mock-moment-'), 'publish momentId');
  eq(helper.state.momentActionLog.length, 3, '三次互动都只执行一次');
});

// ── 7. mock 的响应都能被 S1 的错误码清单覆盖 ──────────────────────────────────
for (const code of ['WECHAT_UNAUTHORIZED', 'WECHAT_NOT_FOUND', 'WECHAT_INVALID_REQUEST', 'WECHAT_INVALID_SEND_REQUEST', 'WECHAT_TEXT_TOO_LONG', 'WECHAT_SEND_IN_PROGRESS', 'WECHAT_SEND_UNKNOWN', 'WECHAT_FEATURE_DISABLED', 'WECHAT_ACCOUNT_GUARD_REJECTED', 'WECHAT_VERSION_UNSUPPORTED', 'WECHAT_WINDOW_NOT_FOUND', 'WECHAT_NOT_LOGGED_IN', 'WECHAT_RATE_LIMITED', 'WECHAT_HELPER_ERROR']) {
  ok(ERROR_CODES[code] === code, `mock 返回的错误码 ${code} 在 S1 ERROR_CODES 清单里`);
}

// ── 8. CLI：显式 --data-dir 才启动；状态文件 0600 原子写；--help/缺参 ─────────────
{
  const dir = path.join(TMP, 'cli-data');
  const args = [MOCK, '--data-dir', dir, '--expected-account', 'wxid_bot_fixture'];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: TMP });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  try {
    const stateFile = path.join(dir, 'helper.json');
    let state = null;
    for (let i = 0; i < 200 && !state; i += 1) {
      await sleep(25);
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { state = null; }
    }
    ok(state !== null, `CLI 写了状态文件（stdout=${stdout.trim()} stderr=${stderr.trim()}）`);
    eq(state.pid, child.pid, '状态文件 pid 是子进程');
    eq(state.adapter, 'mock', '状态文件 adapter=mock');
    eq(state.version, MOCK_HELPER_VERSION, '状态文件 version');
    eq(state.protocolVersion, 1, '状态文件 protocolVersion=1');
    ok(typeof state.token === 'string' && state.token.length >= 32, '状态文件 token');
    ok(typeof state.port === 'number' && state.port > 0, '状态文件 port');
    ok(/^\d{4}-\d{2}-\d{2}T/.test(state.startedAt), '状态文件 startedAt ISO');
    eq(fs.readdirSync(dir).filter((n) => n.includes('.tmp.')), [], '无残留临时文件');
    if (process.platform !== 'win32') ok((fs.statSync(stateFile).mode & 0o777) === 0o600, 'POSIX 状态文件 0600');
    const res = await fetch(`http://127.0.0.1:${state.port}/health`, { headers: { Authorization: `Bearer ${state.token}` } });
    eq(res.status, 200, 'CLI mock health 200');
    eq((await res.json()).adapter, 'mock', 'CLI mock health adapter=mock');
    ok(!stdout.includes(state.token), 'CLI stdout 不含令牌');
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  const noArgs = spawn(process.execPath, [MOCK], { stdio: ['ignore', 'pipe', 'pipe'], cwd: TMP });
  let noArgsErr = '';
  noArgs.stderr.on('data', (d) => { noArgsErr += d.toString('utf8'); });
  const noArgsCode = await new Promise((resolve) => noArgs.once('exit', resolve));
  eq(noArgsCode, 2, '无参数 CLI 退出码 2');
  ok(noArgsErr.includes('--data-dir') || noArgsErr.includes('--state-file'), '无参数提示需要显式目录');
}

// 清理本测试自己 mkdtemp 的临时目录（genzai-wechat-mock-test-*，断言在 os.tmpdir 下）
{
  const resolved = path.resolve(TMP);
  const base = path.resolve(os.tmpdir());
  ok(path.dirname(resolved) === base && path.basename(resolved).startsWith('genzai-wechat-mock-test-'), '测试临时目录在系统 temp 下且前缀匹配');
  fs.rmSync(resolved, { recursive: true, force: true });
  ok(!fs.existsSync(resolved), '测试临时目录已清理');
}

console.log(`✅ test-wechat-helper-mock 通过（${checks} 项断言）`);
