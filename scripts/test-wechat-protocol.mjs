// @domain config-security,bridge
// 微信小助手协议（P73-S1）：健康/版本握手、入站消息、发送请求、发送结果、错误响应；
// 用 scripts/fixtures/wechat 下的共用样例做正例，内联坏输入做负例（失败必须是 {ok:false, code, error, hint}）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_WECHAT_VERSION, WECHAT_PROTOCOL_VERSION, CHAT_TYPES, SEND_KINDS, SEND_CHANNELS, MEDIA_TYPES,
  ERROR_CODES, CLIENT_MSG_ID_RE, WECHAT_MAX_TEXT_CHARS, isValidClientMsgId, makeWechatError,
  normalizeInboundMessage, validateSendRequest, normalizeSendResult, normalizeHelperHealth, normalizeErrorResponse,
} from '../src/wechat/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(FIXTURES, rel), 'utf8'));
const listJson = (dir) => fs.readdirSync(path.join(FIXTURES, dir)).filter((name) => name.endsWith('.json')).sort()
  .map((name) => ({ name, rel: `${dir}/${name}`, data: read(`${dir}/${name}`) }));

let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };
const fails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}：应失败`);
  assert.equal(result.code, code, `${label}：code`);
  assert.ok(typeof result.error === 'string' && result.error.length > 0, `${label}：error 非空`);
  assert.ok(typeof result.hint === 'string' && result.hint.length > 0, `${label}：hint 非空`);
};

// ── 常量自检 ───────────────────────────────────────────────────────────────
{
  ok(SUPPORTED_WECHAT_VERSION === '4.2.0.53', '只验收微信 4.2.0.53');
  ok(WECHAT_PROTOCOL_VERSION === 1, '协议版本从 1 开始');
  eq(CHAT_TYPES, ['private', 'group'], 'chatType 枚举');
  eq(SEND_KINDS, ['text', 'image', 'sticker', 'voice'], '发送类型枚举（本代不做文件/视频）');
  eq(SEND_CHANNELS, ['bg-window', 'uia', 'clipboard', 'ocr', 'unknown'], '发送通道枚举');
  eq(MEDIA_TYPES, ['image', 'sticker', 'voice'], '媒体类型枚举');
  ok(Object.values(ERROR_CODES).every((code) => /^WECHAT_[A-Z0-9_]+$/.test(code)) && Object.isFrozen(ERROR_CODES),
    '错误码表是冻结的 WECHAT_* 清单');
  for (const need of ['WECHAT_HELPER_NOT_RUNNING', 'WECHAT_NOT_LOGGED_IN', 'WECHAT_VERSION_UNSUPPORTED',
    'WECHAT_WINDOW_NOT_FOUND', 'WECHAT_ACCOUNT_GUARD_REJECTED', 'WECHAT_FOREGROUND_DENIED',
    'WECHAT_SEND_UNKNOWN', 'WECHAT_RATE_LIMITED', 'WECHAT_EMPTY_REPLY', 'WECHAT_TOO_MANY_BUBBLES',
    'WECHAT_BUBBLE_TOO_LONG', 'WECHAT_BLACKLISTED', 'WECHAT_NOT_WHITELISTED', 'WECHAT_DAILY_LIMIT']) {
    ok(ERROR_CODES[need] === need, `错误码清单含 ${need}`);
  }
  ok(makeWechatError('WECHAT_RATE_LIMITED', '限频', '稍后再试').code === 'WECHAT_RATE_LIMITED', 'makeWechatError 构造失败对象');
}

// ── 健康 / 版本握手 ────────────────────────────────────────────────────────
{
  const raw = read('health/ok-logged-in.json');
  const r = normalizeHelperHealth(raw);
  ok(r.ok === true, 'health 样例归一成功');
  eq(r.health, {
    protocolVersion: 1, helperVersion: '0.1.0-s1-contract', wechatVersion: '4.2.0.53',
    supportedVersion: '4.2.0.53', loggedIn: true, windowFound: true,
    account: { id: 'wxid_bot_fixture', name: '小助手（夹具）' },
  }, 'health 归一字段固定');
  const tmp = (patch) => normalizeHelperHealth({ ...raw, ...patch });
  fails(tmp({ wechatVersion: '4.2.1.1' }), 'WECHAT_VERSION_UNSUPPORTED', '版本 4.2.1.1');
  const v = tmp({ wechatVersion: '4.2.1.1' });
  ok(v.error.includes('4.2.1.1') && v.error.includes('4.2.0.53') && v.hint.includes('4.2.0.53'), '版本不符报错写清实际/支持/提示');
  fails(tmp({ wechatVersion: '' }), 'WECHAT_INVALID_HEALTH', '空版本');
  fails(tmp({ wechatVersion: 42053 }), 'WECHAT_INVALID_HEALTH', '数字版本');
  fails(tmp({ protocolVersion: 2 }), 'WECHAT_PROTOCOL_UNSUPPORTED', '协议版本不符');
  fails(tmp({ protocolVersion: undefined }), 'WECHAT_INVALID_HEALTH', '缺协议版本');
  fails(tmp({ protocolVersion: '1' }), 'WECHAT_INVALID_HEALTH', '协议版本为字符串');
  fails(tmp({ loggedIn: 'true' }), 'WECHAT_INVALID_HEALTH', 'loggedIn 字符串');
  fails(tmp({ windowFound: 1 }), 'WECHAT_INVALID_HEALTH', 'windowFound 非布尔');
  fails(tmp({ loggedIn: true, account: null }), 'WECHAT_INVALID_HEALTH', '已登录但缺账号');
  fails(tmp({ loggedIn: true, account: { id: '  ', name: 'x' } }), 'WECHAT_INVALID_HEALTH', '已登录但账号 id 为空');
  const offline = normalizeHelperHealth({ ...raw, loggedIn: false, windowFound: false, account: null });
  ok(offline.ok === true && offline.health.loggedIn === false && offline.health.windowFound === false && offline.health.account === null,
    '未登录是合法健康状态（ok:true, loggedIn:false），由调用方映射 WECHAT_NOT_LOGGED_IN');
  const minimal = normalizeHelperHealth({ protocolVersion: 1, wechatVersion: '4.2.0.53' });
  ok(minimal.ok === true && minimal.health.loggedIn === false && minimal.health.windowFound === false
    && minimal.health.helperVersion === '' && minimal.health.account === null, '缺省登录/窗口状态按 false（fail-safe）');
  fails(normalizeHelperHealth(null), 'WECHAT_INVALID_HEALTH', '健康响应 null');
  fails(normalizeHelperHealth('ok'), 'WECHAT_INVALID_HEALTH', '健康响应字符串');
  fails(normalizeHelperHealth({ ok: false, code: 'WECHAT_NOT_LOGGED_IN', error: '未登录', hint: '先登录' }),
    'WECHAT_NOT_LOGGED_IN', '健康响应 ok:false 透传错误码');
  fails(normalizeHelperHealth({ ...raw, ok: 'yes' }), 'WECHAT_INVALID_HEALTH', '健康响应 ok 非布尔');
}

// ── 入站消息：正例样例 ─────────────────────────────────────────────────────
{
  const list = listJson('inbound');
  ok(list.length >= 6, '入站消息夹具至少 6 条（私聊/群 @/名字/引用/普通/富媒体）');
  const ids = new Set();
  for (const { data, rel } of list) {
    const r = normalizeInboundMessage(data);
    ok(r.ok === true, `${rel} 归一成功`);
    const m = r.message;
    eq(Object.keys(m).sort(), ['chatId', 'chatType', 'media', 'mentionedMe', 'msgId', 'quote', 'quotedMe', 'senderId', 'senderName', 'text', 'timestamp'],
      `${rel} 输出字段固定`);
    ok(typeof m.msgId === 'string' && m.msgId.length > 0 && !ids.has(m.msgId), `${rel} msgId 非空且稳定唯一`);
    ids.add(m.msgId);
    ok((CHAT_TYPES.includes(m.chatType)) && typeof m.chatId === 'string' && m.chatId.length > 0, `${rel} chatId/chatType`);
    ok(typeof m.senderId === 'string' && m.senderId.length > 0 && typeof m.senderName === 'string', `${rel} sender`);
    ok(typeof m.text === 'string' && Number.isInteger(m.timestamp) && m.timestamp >= 0, `${rel} text/timestamp`);
    ok(typeof m.mentionedMe === 'boolean' && typeof m.quotedMe === 'boolean', `${rel} mentionedMe/quotedMe 已布尔化`);
    ok(m.quote === null || (typeof m.quote.msgId === 'string' && m.quote.msgId.length > 0), `${rel} quote 为 null 或含 msgId`);
    ok(Array.isArray(m.media) && m.media.every((x) => MEDIA_TYPES.includes(x.type) && x.mediaId.length > 0), `${rel} media 合法`);
  }
  const at = normalizeInboundMessage(read('inbound/group-at.json')).message;
  ok(at.chatType === 'group' && at.mentionedMe === true && at.quote === null && at.quotedMe === false, '群 @ 样例：mentionedMe=true、无引用');
  const name = normalizeInboundMessage(read('inbound/group-name.json')).message;
  ok(name.mentionedMe === false && name.text.includes('小助手'), '群叫名字样例：mentionedMe 仍由 helper 报 false，名字靠桥接文本匹配');
  const quote = normalizeInboundMessage(read('inbound/group-quote.json')).message;
  ok(quote.quotedMe === true && quote.quote && quote.quote.quotedMe === true && quote.quote.msgId === 'wxmsg-fixture-0002', '群引用样例：quote/quotedMe 归一并保留被引用 id');
  const rich = normalizeInboundMessage(read('inbound/private-rich.json')).message;
  ok(rich.quotedMe === true && rich.media.length === 2, '私聊富媒体样例：引用 + 两条媒体');
  eq(rich.media[0], { mediaId: 'media-fixture-0001', type: 'image', mime: 'image/png', sizeBytes: 123456, durationMs: 0, width: 1080, height: 1440 },
    '图片媒体归一（缺省 durationMs=0）');
  eq(rich.media[1], { mediaId: 'media-fixture-0002', type: 'voice', mime: 'audio/silk', sizeBytes: 8192, durationMs: 3200, width: 0, height: 0 },
    '语音媒体归一（缺省 width/height=0）');
  const plain = normalizeInboundMessage(read('inbound/private-text.json')).message;
  ok(plain.quote === null && plain.quotedMe === false && plain.media.length === 0 && plain.mentionedMe === false, '缺省 quote/media/布尔字段');
}

// ── 入站消息：布尔化与额外字段 ─────────────────────────────────────────────
{
  const base = read('inbound/private-text.json');
  const m = (patch) => normalizeInboundMessage({ ...base, ...patch });
  ok(m({ mentionedMe: 1 }).message.mentionedMe === true, 'mentionedMe=1 布尔化为 true');
  ok(m({ mentionedMe: 'true' }).message.mentionedMe === true, 'mentionedMe="true" 布尔化为 true');
  ok(m({ mentionedMe: ' TRUE ' }).message.mentionedMe === true, 'mentionedMe 字符串去空白大小写');
  ok(m({ mentionedMe: 'false' }).message.mentionedMe === false, 'mentionedMe="false" → false');
  ok(m({ mentionedMe: 0 }).message.mentionedMe === false, 'mentionedMe=0 → false');
  ok(m({ mentionedMe: 'yes' }).message.mentionedMe === false, 'mentionedMe 脏字符串 → false（fail-safe）');
  ok(m({ mentionedMe: undefined }).message.mentionedMe === false, 'mentionedMe 缺省 → false');
  ok(m({ timestamp: '1800000000000' }).message.timestamp === 1800000000000, '数字字符串时间戳归一为数字');
  ok(m({ text: undefined }).message.text === '', '缺省 text → 空串（语音/图片消息）');
  ok(m({ extraFromFuture: { x: 1 } }).message.extraFromFuture === undefined, '未知字段不透传');
  const q = m({ quote: { msgId: ' q1 ', senderName: '朋友', quotedMe: 1 }, quotedMe: undefined }).message;
  ok(q.quote.msgId === 'q1' && q.quote.quotedMe === true && q.quotedMe === true && q.quote.senderId === '' && q.quote.text === '',
    'quote 归一（trim msgId、缺省字段空串、quotedMe 布尔化）');
}

// ── 入站消息：坏输入拒绝 ───────────────────────────────────────────────────
{
  const base = read('inbound/private-text.json');
  const bad = (patch, code = 'WECHAT_INVALID_MESSAGE') => fails(normalizeInboundMessage({ ...base, ...patch }), code, `入站坏输入 ${JSON.stringify(Object.keys(patch))}`);
  fails(normalizeInboundMessage(null), 'WECHAT_INVALID_MESSAGE', '入站 null');
  fails(normalizeInboundMessage([]), 'WECHAT_INVALID_MESSAGE', '入站数组');
  bad({ msgId: '' }); bad({ msgId: '   ' }); bad({ msgId: undefined }); bad({ msgId: 123 });
  bad({ chatId: '' }); bad({ chatId: 42 });
  bad({ chatType: 'channel' }); bad({ chatType: undefined }); bad({ chatType: 'Private' });
  bad({ senderId: '' }); bad({ senderId: null });
  bad({ senderName: undefined }); bad({ senderName: null }); bad({ senderName: 42 });
  bad({ text: 123 }); bad({ text: ['a'] });
  bad({ timestamp: '2027-01-15T00:00:00Z' }); bad({ timestamp: -1 }); bad({ timestamp: 1.5 }); bad({ timestamp: 'abc' }); bad({ timestamp: undefined });
  bad({ quote: 'wxmsg-fixture-0001' }); bad({ quote: { msgId: '' } }); bad({ quote: { msgId: 'x', text: 5 } });
  bad({ media: 'not-array' }); bad({ media: [null] }); bad({ media: [{ mediaId: '', type: 'image' }] });
  bad({ media: [{ mediaId: 'm1', type: 'file' }] }); bad({ media: [{ mediaId: 'm1', type: 'video' }] });
  bad({ media: [{ mediaId: 'm1', type: 'image', sizeBytes: -1 }] });
  bad({ media: [{ mediaId: 'm1', type: 'image', width: 'big' }] });
  // 1.5 的时间戳即使能整除也拒绝：不清楚秒/毫秒的脏数据不能悄悄接收。
  eq(normalizeInboundMessage({ ...base, timestamp: 1800000000000.0 }).ok, true, '整数值的 number 时间戳可接收');
}

// ── 发送请求：正例样例 + 引用不改文本 ──────────────────────────────────────
{
  const list = listJson('send-request');
  const kinds = new Set();
  const ids = new Set();
  for (const { data, rel } of list) {
    const r = validateSendRequest(data);
    ok(r.ok === true, `${rel} 校验通过`);
    kinds.add(r.request.kind);
    ok(!ids.has(r.request.clientMsgId) && isValidClientMsgId(r.request.clientMsgId), `${rel} clientMsgId 合法且唯一`);
    ids.add(r.request.clientMsgId);
    eq(Object.keys(r.request).sort(), Object.keys(validateSendRequest(data).request).sort(), `${rel} 归一形状稳定`);
  }
  eq([...kinds].sort(), ['image', 'sticker', 'text', 'voice'], '发送请求样例覆盖文字/图片/表情/语音');
  const quoteReq = read('send-request/text-quote.json');
  const q = validateSendRequest(quoteReq);
  ok(q.request.text === quoteReq.text && q.request.quoteMessageId === 'wxmsg-fixture-0002', '带引用发送不改 text、保留 quoteMessageId');
  ok(quoteReq.chatType === 'group' && q.request.chatType === 'group', '群聊发送请求保留 chatType');
  const textReq = read('send-request/text.json');
  ok(validateSendRequest(textReq).request.quoteMessageId === undefined, '未引用时 request 不带 quoteMessageId 键');
  const voice = validateSendRequest(read('send-request/voice.json'));
  ok(voice.request.durationMs === 3200 && voice.request.filePath.endsWith('reply_0001.mp3'), '语音请求保留 filePath/durationMs');
  const withExtras = validateSendRequest({ ...textReq, bubbles: ['x'], raw: 'ignored', to: 'somewhere' });
  ok(withExtras.ok === true && withExtras.request.bubbles === undefined && withExtras.request.raw === undefined
    && withExtras.request.to === undefined, '发送请求只保留契约字段，不把未知字段透传给小助手');
  const withNullQuote = validateSendRequest({ ...textReq, quoteMessageId: null });
  ok(withNullQuote.ok === true && !('quoteMessageId' in withNullQuote.request), 'quoteMessageId=null 视为不引用');
}

// ── 发送请求：坏输入 ───────────────────────────────────────────────────────
{
  const base = read('send-request/text.json');
  const bad = (patch, code = 'WECHAT_INVALID_SEND_REQUEST') => fails(validateSendRequest({ ...base, ...patch }), code, `发送请求坏输入 ${JSON.stringify(Object.keys(patch))}`);
  fails(validateSendRequest(null), 'WECHAT_INVALID_SEND_REQUEST', '发送请求 null');
  fails(validateSendRequest([]), 'WECHAT_INVALID_SEND_REQUEST', '发送请求数组');
  bad({ kind: 'file' }); bad({ kind: undefined }); bad({ kind: 'TEXT' });
  bad({ chatId: '' }); bad({ chatId: 42 }); bad({ chatType: 'channel' }); bad({ chatType: undefined });
  bad({ clientMsgId: 'short' }); bad({ clientMsgId: 'has space in it' }); bad({ clientMsgId: '-badstart1' }); bad({ clientMsgId: undefined });
  bad({ clientMsgId: 'a'.repeat(81) }); bad({ clientMsgId: 'a'.repeat(7) }); bad({ clientMsgId: 'x'.repeat(8) + '!' });
  bad({ text: '' }); bad({ text: '   \n\t' }); bad({ text: 123 }); bad({ text: null });
  bad({ text: '字'.repeat(WECHAT_MAX_TEXT_CHARS + 1) }, 'WECHAT_TEXT_TOO_LONG');
  bad({ quoteMessageId: 42 }); bad({ quoteMessageId: '   ' });
  const image = read('send-request/image.json');
  fails(validateSendRequest({ ...image, filePath: '' }), 'WECHAT_INVALID_SEND_REQUEST', '图片缺 filePath');
  fails(validateSendRequest({ ...image, filePath: 42 }), 'WECHAT_INVALID_SEND_REQUEST', '图片 filePath 非字符串');
  fails(validateSendRequest({ ...image, filePath: 'C:/a\nb.png' }), 'WECHAT_INVALID_SEND_REQUEST', 'filePath 含换行');
  const sticker = read('send-request/sticker.json');
  fails(validateSendRequest({ kind: 'sticker', chatId: sticker.chatId, chatType: sticker.chatType, clientMsgId: sticker.clientMsgId }),
    'WECHAT_INVALID_SEND_REQUEST', '表情缺 filePath');
  ok(validateSendRequest({ ...image, kind: 'sticker', filePath: sticker.filePath }).ok === true, '表情带 filePath 校验通过');
  const voice = read('send-request/voice.json');
  fails(validateSendRequest({ ...voice, durationMs: -1 }), 'WECHAT_INVALID_SEND_REQUEST', '语音 durationMs 负数');
  fails(validateSendRequest({ ...voice, durationMs: '3200' }), 'WECHAT_INVALID_SEND_REQUEST', '语音 durationMs 字符串');
  const okEdge = validateSendRequest({ ...base, text: '字'.repeat(WECHAT_MAX_TEXT_CHARS) });
  ok(okEdge.ok === true && Array.from(okEdge.request.text).length === WECHAT_MAX_TEXT_CHARS, 'text 上限边界允许');
  ok(isValidClientMsgId('a'.repeat(80)) && isValidClientMsgId('wcm-1800000000000-0001') && !isValidClientMsgId('a'.repeat(7))
    && CLIENT_MSG_ID_RE.test('A1_b.c:d-e'), '幂等键格式与边界');
}

// ── 发送结果：正例样例 ─────────────────────────────────────────────────────
{
  const list = listJson('send-result');
  let success = 0; let failure = 0;
  for (const { data, rel } of list) {
    const r = normalizeSendResult(data);
    ok(r.ok === true, `${rel} 结果形状合法`);
    if (r.result.ok) {
      success += 1;
      ok(Array.isArray(r.result.messageIds) && r.result.messageIds.length > 0 && r.result.messageId === r.result.messageIds[0],
        `${rel} 成功结果带 messageId/messageIds`);
      ok(SEND_CHANNELS.includes(r.result.channel) && r.result.channel !== 'unknown', `${rel} 成功必须报具体通道`);
      ok(r.result.foregroundTouched === data.foregroundTouched && typeof r.result.foregroundTouched === 'boolean', `${rel} 如实保留是否碰前台`);
    } else {
      failure += 1;
      ok(ERROR_CODES[r.result.code] === r.result.code || /^[A-Z][A-Z0-9_]+$/.test(r.result.code), `${rel} 失败结果带失败码`);
      ok(typeof r.result.error === 'string' && typeof r.result.hint === 'string', `${rel} 失败结果带 error/hint`);
      ok(SEND_CHANNELS.includes(r.result.channel), `${rel} 失败结果 channel 合法`);
    }
  }
  ok(success >= 2 && failure >= 3, '发送结果夹具覆盖成功与失败');
  const bg = normalizeSendResult(read('send-result/ok-bg-window.json')).result;
  eq(bg, { ok: true, messageId: 'wxmsg-out-fixture-0001', messageIds: ['wxmsg-out-fixture-0001'],
    channel: 'bg-window', foregroundTouched: false, deduplicated: false }, '后台成功结果归一');
  const multi = normalizeSendResult(read('send-result/ok-clipboard-multiple.json')).result;
  ok(multi.messageId === 'wxmsg-out-fixture-0002' && multi.messageIds.length === 2 && multi.channel === 'clipboard'
    && multi.foregroundTouched === true && multi.deduplicated === false, '剪贴板兜底成功：多 id、碰前台=true');
  const unknown = normalizeSendResult(read('send-result/fail-send-unknown.json')).result;
  ok(unknown.ok === false && unknown.code === 'WECHAT_SEND_UNKNOWN' && unknown.channel === 'bg-window'
    && unknown.foregroundTouched === false, '结果未知是合法失败结果（可审计、不丢）');
  ok(normalizeSendResult(read('send-result/fail-version-unsupported.json')).result.code === 'WECHAT_VERSION_UNSUPPORTED',
    '版本不符失败结果码保留');
  ok(normalizeSendResult(read('send-result/fail-foreground-denied.json')).result.code === 'WECHAT_FOREGROUND_DENIED',
    '需前台被拒失败结果码保留');
  const merged = normalizeSendResult({ ok: true, messageId: 'a', messageIds: ['b', 'a', 'b'], channel: 'uia', foregroundTouched: true, deduplicated: true }).result;
  eq([merged.messageId, merged.messageIds, merged.deduplicated], ['a', ['a', 'b'], true], 'messageId+messageIds 去重保序、messageId 置首');
  const failRetry = normalizeSendResult({ ok: false, code: 'WECHAT_RATE_LIMITED', error: '限频', hint: '等等', retryAfterMs: 12000.2 }).result;
  ok(failRetry.retryAfterMs === 12001 && failRetry.channel === 'unknown' && failRetry.foregroundTouched === false,
    '失败结果缺省 channel=unknown/foregroundTouched=false，retryAfterMs 向上取整保留');
  const dedup = normalizeSendResult({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '未知', hint: '查', foregroundTouched: true, channel: 'ocr' }).result;
  ok(dedup.channel === 'ocr' && dedup.foregroundTouched === true, '失败结果保留实际通道与碰前台标记');
}

// ── 发送结果：坏输入 ───────────────────────────────────────────────────────
{
  const good = { ok: true, messageId: 'm1', channel: 'bg-window', foregroundTouched: false };
  const bad = (patch, label) => fails(normalizeSendResult({ ...good, ...patch }), 'WECHAT_INVALID_SEND_RESULT', `发送结果坏输入 ${label || JSON.stringify(Object.keys(patch))}`);
  fails(normalizeSendResult(null), 'WECHAT_INVALID_SEND_RESULT', '发送结果 null');
  fails(normalizeSendResult([]), 'WECHAT_INVALID_SEND_RESULT', '发送结果数组');
  bad({ ok: undefined }, '缺 ok');
  bad({ ok: 'true' }, 'ok 字符串');
  bad({ ok: 1 }, 'ok 数字');
  bad({ messageId: '' }, '空 messageId');
  bad({ messageId: undefined }, '成功缺 id');
  bad({ messageId: undefined, messageIds: [] }, '成功 messageIds 空');
  bad({ messageIds: ['', 'm2'] }, 'messageIds 有空项');
  bad({ messageIds: 'm1' }, 'messageIds 非数组');
  bad({ channel: undefined }, '成功缺 channel');
  bad({ channel: 'unknown' }, '成功 channel=unknown');
  bad({ channel: 'magic' }, '未知 channel');
  bad({ foregroundTouched: undefined }, '成功缺 foregroundTouched');
  bad({ foregroundTouched: 'false' }, 'foregroundTouched 字符串');
  fails(normalizeSendResult({ ok: false, error: 'x', hint: 'y' }), 'WECHAT_INVALID_SEND_RESULT', '失败缺 code');
  fails(normalizeSendResult({ ok: false, code: 'wechat_error', error: 'x', hint: 'y' }), 'WECHAT_INVALID_SEND_RESULT', '失败 code 小写');
  fails(normalizeSendResult({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: 'x', hint: 'y', channel: 'magic' }),
    'WECHAT_INVALID_SEND_RESULT', '失败 channel 非法');
  fails(normalizeSendResult({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: 'x', hint: 'y', retryAfterMs: -1 }),
    'WECHAT_INVALID_SEND_RESULT', '失败 retryAfterMs 负数');
  const noHint = normalizeSendResult({ ok: false, code: 'WECHAT_HELPER_ERROR' });
  ok(noHint.ok === true && noHint.result.error === '' && noHint.result.hint === '', '失败结果的 error/hint 可缺省为空串');
}

// ── 错误响应 ───────────────────────────────────────────────────────────────
{
  const list = listJson('error');
  ok(list.length >= 8, '错误响应夹具至少 8 条');
  const codes = new Set();
  for (const { data, rel } of list) {
    const r = normalizeErrorResponse(data);
    ok(r.ok === true, `${rel} 是合法错误响应`);
    ok(r.error.ok === false && ERROR_CODES[r.error.code] === r.error.code, `${rel} code 在错误码清单里`);
    ok(r.error.error.length > 0 && r.error.hint.length > 0, `${rel} error/hint 非空`);
    codes.add(r.error.code);
  }
  for (const code of ['WECHAT_HELPER_NOT_RUNNING', 'WECHAT_NOT_LOGGED_IN', 'WECHAT_VERSION_UNSUPPORTED',
    'WECHAT_WINDOW_NOT_FOUND', 'WECHAT_ACCOUNT_GUARD_REJECTED', 'WECHAT_FOREGROUND_DENIED',
    'WECHAT_SEND_UNKNOWN', 'WECHAT_RATE_LIMITED']) {
    ok(codes.has(code), `错误响应样例覆盖 ${code}`);
  }
  ok(normalizeErrorResponse(read('error/rate-limited.json')).error.retryAfterMs === 12000, '限频错误保留 retryAfterMs');
  fails(normalizeErrorResponse(null), 'WECHAT_INVALID_ERROR_RESPONSE', '错误响应 null');
  fails(normalizeErrorResponse({ ok: true, code: 'WECHAT_X_ERROR' }), 'WECHAT_INVALID_ERROR_RESPONSE', '错误响应 ok:true');
  fails(normalizeErrorResponse({ ok: false, error: 'x', hint: 'y' }), 'WECHAT_INVALID_ERROR_RESPONSE', '错误响应缺 code');
  fails(normalizeErrorResponse({ ok: false, code: 'bad', error: 'x', hint: 'y' }), 'WECHAT_INVALID_ERROR_RESPONSE', '错误响应 code 形式不对');
  fails(normalizeErrorResponse({ ok: false, code: 'WECHAT_RATE_LIMITED', retryAfterMs: 'soon' }), 'WECHAT_INVALID_ERROR_RESPONSE',
    '错误响应 retryAfterMs 非数字');
  const minimal = normalizeErrorResponse({ ok: false, code: 'WECHAT_HELPER_ERROR' });
  ok(minimal.ok === true && minimal.error.error === '' && minimal.error.hint === '', '错误响应 error/hint 可缺省为空串');
}

console.log(`✅ test-wechat-protocol 通过（${checks} 项断言）`);
