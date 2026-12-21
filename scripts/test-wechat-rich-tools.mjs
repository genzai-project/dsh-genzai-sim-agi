// @domain config-security,bridge
// P73-S6 R17：微信富媒体工具（看图 / 表情检索·发送·收藏 / 受控图片发送）——全部用 mock helper + 临时目录，不碰真微信/真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService, WECHAT_CORE_TOOL_NAMES, WECHAT_RICH_TOOL_NAMES, WECHAT_ALL_TOOL_NAMES } from '../src/bridge/wechat/tool-service.js';
import { createWechatHelperClient } from '../src/wechat/helper-client.js';
import { registerWechatTools } from '../src/mcp-wechat-tools.js';
import { normalizeErrorResponse } from '../src/wechat/protocol.js';
import { mcpToolInScope } from '../src/tool-scope.js';
import { createWechatMediaStore, sniffImageMime } from '../src/wechat/media-store.js';

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const STRANGER = 'wxid_stranger_fixture';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_FRIEND = `wechat:${ACCOUNT}:private:${FRIEND}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `（${extra}）` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const fails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}: ok 应为 false`);
  assert.equal(result.code, code, `${label}: code`);
  assert.equal(typeof result.error, 'string', `${label}: error 应为字符串`);
  assert.equal(typeof result.hint, 'string', `${label}: hint 应为字符串`);
  assert.equal(normalizeErrorResponse(result).ok, true, `${label}: 失败对象符合协议`);
};

const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s6-rich-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function writeHelperState(dir, helper) {
  const wechatDir = path.join(dir, 'wechat');
  fs.mkdirSync(wechatDir, { recursive: true });
  fs.writeFileSync(path.join(wechatDir, 'helper.json'), JSON.stringify({
    host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid,
    version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true,
  }, null, 2), { mode: 0o600 });
}
async function makeHelper(options = {}) {
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, ...options });
  helpers.push(helper);
  return helper;
}
async function makeEnv(helperOptions = {}, prefix = 'env') {
  const dir = tempDir(prefix);
  // 真实部署里 helper 的 data_dir=<dataRoot>/wechat → 受管媒体目录就是 <dataRoot>/wechat/media；mock 也这样对齐。
  const helper = await makeHelper({ mediaDir: path.join(dir, 'wechat', 'media'), ...helperOptions });
  writeHelperState(dir, helper);
  return { dir, helper };
}
function makeConfig(overrides = {}) {
  const send = overrides.send || {};
  return {
    admin: overrides.admin ?? [OWNER],
    allow: { private: overrides.allow?.private ?? [FRIEND], groups: overrides.allow?.groups ?? [GROUP] },
    deny: { users: overrides.deny?.users ?? [] },
    send: {
      splitReplies: send.splitReplies ?? true,
      maxBubbles: send.maxBubbles ?? 4,
      maxCharsPerBubble: send.maxCharsPerBubble ?? 180,
      minIntervalMs: send.minIntervalMs ?? 0,
      maxIntervalMs: send.maxIntervalMs ?? 0,
      perChatPerMinute: send.perChatPerMinute ?? 20,
      globalPerMinute: send.globalPerMinute ?? 50,
      outbox: { maxAttempts: send.outbox?.maxAttempts ?? 3, retryBaseMs: send.outbox?.retryBaseMs ?? 100, maxAgeMs: send.outbox?.maxAgeMs ?? 60000 },
    },
    stickers: overrides.stickers,
  };
}
function makeService(dir, config, { helper = undefined, helperOptions = {}, start = 1_900_000_000_000, voiceOptions = {}, momentsOptions = {} } = {}) {
  let now = start;
  const clock = { get now() { return now; }, advance(ms) { now += ms; } };
  const service = createWechatToolService({
    dataRoot: dir, getWechatConfig: () => config, now: () => now,
    sleep: async () => {}, random: () => 0.5,
    ...(helper ? { helper } : {}),
    helperOptions: { healthTimeoutMs: 500, timeoutMs: 2000, sendTimeoutMs: 4000, ...helperOptions },
    ...(Object.keys(voiceOptions).length ? { voiceOptions } : {}),
    ...(Object.keys(momentsOptions).length ? { momentsOptions } : {}),
  });
  return { service, clock };
}
function decodeDataUrl(data) { return Buffer.from(String(data), 'base64'); }

try {
  // ── 1. 工具名单 / scope / MCP 注册与 schema ────────────────────────────────
  {
    eq(WECHAT_CORE_TOOL_NAMES.length, 8, '核心工具 8 个（P74-S5 R14 新增 wx_wait_for_messages）');
    eq(WECHAT_RICH_TOOL_NAMES.length, 11, 'S6 新增 11 个富媒体/语音/朋友圈工具');
    eq(WECHAT_ALL_TOOL_NAMES.length, 19, '微信工具共 19 个');
    for (const name of WECHAT_RICH_TOOL_NAMES) {
      eq(mcpToolInScope('wechat', name), true, `wechat scope 放行 ${name}`);
      for (const scope of ['main', 'qq', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
        eq(mcpToolInScope(scope, name), false, `${scope} scope 不放行 ${name}`);
      }
    }
    const fakeServer = () => { const tools = new Map(); return { tools, tool(name, description, shape, handler) { tools.set(name, { name, description, shape, handler }); } }; };
    const wxServer = fakeServer();
    const reg = registerWechatTools(wxServer, { toolScope: 'wechat', inScope: (n) => mcpToolInScope('wechat', n) });
    eq(reg.registered.length, 19, 'wechat scope 注册全部 19 个工具');
    for (const name of WECHAT_RICH_TOOL_NAMES) {
      const t = wxServer.tools.get(name);
      ok(t && t.shape && t.shape.token, `${name} 已注册且 schema 带 token`);
      ok(String(t.shape.token.description || '').includes('把唤醒提示里的【会话令牌】原样传入'), `${name} token 描述写清原样传入`);
      ok(String(t.description || '').length > 8, `${name} 有可读说明`);
      for (const forbidden of ['filePath', 'path', 'localPath', 'absPath', 'url']) {
        ok(!(forbidden in t.shape), `${name} schema 不接受任意路径/URL 参数 ${forbidden}`);
      }
    }
    for (const scope of ['main', 'qq', 'bili', 'paint', 'work']) {
      const s = fakeServer();
      eq(registerWechatTools(s, { toolScope: scope, inScope: (n) => mcpToolInScope(scope, n) }).registered.length, 0, `${scope} scope 不注册任何 wx_*`);
    }
    // 缺 token 友好失败（MCP wrapper）
    const missing = await wxServer.tools.get('wx_send_image').handler({});
    ok(missing.isError === true, '富媒体工具缺 token → isError:true');
    eq(JSON.parse(missing.content[0].text).code, 'WECHAT_TOKEN_INVALID', '缺 token 错误码');
  }

  // ── 2. helper-client 新方法（媒体获取/媒体发送/朋友圈读与动作）──────────────
  {
    const env = await makeEnv({}, 'client');
    const client = createWechatHelperClient({ dataRoot: env.dir, healthTimeoutMs: 500, timeoutMs: 2000, sendTimeoutMs: 4000 });
    const media = await client.getMedia('wxmsg-fixture-0006', 'media-fixture-0001');
    ok(media.ok === true && media.media.type === 'image' && media.media.mime === 'image/png', 'getMedia 取回图片元数据');
    ok(path.isAbsolute(media.media.path) && fs.existsSync(media.media.path) && media.media.sizeBytes === fs.statSync(media.media.path).size, 'getMedia 返回受管绝对路径与实际大小');
    const bytes = fs.readFileSync(media.media.path);
    eq(sniffImageMime(bytes), 'image/png', 'mock 媒体是真实 PNG 字节');
    eq((await client.getMedia('../etc', 'x')).code, 'WECHAT_INVALID_REQUEST', 'getMedia 非法 id → INVALID_REQUEST');
    eq((await client.getMedia('wxmsg-fixture-0006', 'media-not-exist')).code, 'WECHAT_NOT_FOUND', 'getMedia 不存在的媒体 → NOT_FOUND');
    const okImage = await client.sendImage({ chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-img-0001', filePath: media.media.path });
    ok(okImage.ok === true && okImage.result.ok === true && okImage.result.channel === 'bg-window', 'helper-client sendImage 成功并过 normalizeSendResult');
    const okSticker = await client.sendSticker({ chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-stk-0001', filePath: media.media.path });
    ok(okSticker.ok === true && okSticker.result.ok === true, 'helper-client sendSticker 成功');
    const okVoice = await client.sendVoice({ chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-voi-0001', filePath: media.media.path, durationMs: 900 });
    ok(okVoice.ok === true && okVoice.result.ok === true, 'helper-client sendVoice 成功');
    eq(env.helper.getSent().map((s) => s.kind), ['image', 'sticker', 'voice'], 'mock 收到 image/sticker/voice 三种发送');
    eq(env.helper.getSent()[2].durationMs, 900, 'voice durationMs 透传');
    eq((await client.sendMedia({ kind: 'text', chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-bad-0001', filePath: media.media.path })).code, 'WECHAT_INVALID_SEND_REQUEST', 'sendMedia 拒绝 text（文字走 sendText）');
    // 小助手对 media 的脚本化失败/unknown
    env.helper.queueSend({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '表情未开放', hint: '如实告知' });
    const denied = await client.sendSticker({ chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-stk-0002', filePath: media.media.path });
    ok(denied.ok === true && denied.result.ok === false && denied.result.code === 'WECHAT_FEATURE_DISABLED', 'helper FEATURE_DISABLED 原样上报');
    env.helper.queueSend('fail-send-unknown');
    const unknown = await client.sendImage({ chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-client-img-0003', filePath: media.media.path });
    ok(unknown.ok === true && unknown.result.ok === false && unknown.result.code === 'WECHAT_SEND_UNKNOWN', 'helper SEND_UNKNOWN 原样上报（不谎报成功）');
    // 朋友圈读取 + 动作
    env.helper.state.moments = [{ momentId: 'moment-mock-0001', authorId: FRIEND, authorName: '朋友', text: 'mock 动态', timestamp: 1800000040000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c0' }];
    env.helper.state.momentActions = true;
    const moments = await client.listMoments({ limit: 5 });
    ok(moments.ok === true && moments.moments.length === 1 && moments.moments[0].momentId === 'moment-mock-0001' && moments.moments[0].comments.length === 0, 'helper-client listMoments 归一');
    const liked = await client.likeMoment('moment-mock-0001', { clientMsgId: 'wmm-client-like-0001' });
    ok(liked.ok === true && liked.result.liked === true && liked.result.momentId === 'moment-mock-0001', 'helper-client likeMoment 成功');
    const replay = await client.likeMoment('moment-mock-0001', { clientMsgId: 'wmm-client-like-0001' });
    ok(replay.ok === true && replay.result.deduplicated === true, '同一 clientMsgId 重放 → deduplicated:true');
    const commented = await client.commentMoment('moment-mock-0001', { clientMsgId: 'wmm-client-comment-01', text: '好耶' });
    ok(commented.ok === true && commented.result.commentId && commented.result.momentId === 'moment-mock-0001', 'helper-client commentMoment 成功');
    const published = await client.publishMoment({ clientMsgId: 'wmm-client-pub-0001', text: 'hello' });
    ok(published.ok === true && typeof published.result.momentId === 'string' && published.result.momentId.length > 0, 'helper-client publishMoment 成功');
    env.helper.state.momentActions = false;
    const disabled = await client.likeMoment('moment-mock-0001', { clientMsgId: 'wmm-client-like-0002' });
    ok(disabled.ok === false && disabled.code === 'WECHAT_FEATURE_DISABLED', 'momentActions=false → FEATURE_DISABLED');
  }

  // ── 3. wx_get_message_images：当前会话看图 + MCP 图片块 ─────────────────────
  {
    const env = await makeEnv({}, 'images');
    const config = makeConfig();
    const { service } = makeService(env.dir, config);
    const tokenOwner = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const tokenFriend = service.issueWechatSessionToken({ key: KEY_FRIEND }).token;
    const call = (name, token, args) => service.callTool({ name, token, args });
    // 未鉴权
    fails(await service.callTool({ name: 'wx_get_message_images', token: 'wxs_bad_token_000000000000000000000000000000000000', args: { msgId: 'wxmsg-fixture-0006' } }), 'WECHAT_TOKEN_INVALID', '错令牌被拒');
    // 正常看图
    const img = await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006' });
    ok(img.ok === true && img.count === 1 && img.total === 1, '当前会话消息里的图片被取回');
    eq(img.images[0].mimeType, 'image/png', '图片块 mimeType');
    eq(img.images[0].kind, 'image', '图片块 kind');
    ok(img.images[0].data.length > 20 && img.images[0].bytes > 0 && img.images[0].shrunk === false, '图片块带 base64 data 与字节数');
    eq(sniffImageMime(decodeDataUrl(img.images[0].data)), 'image/png', 'base64 解码是合法 PNG');
    ok(!JSON.stringify(img).includes(env.helper.mediaDir.replace(/\\/g, '\\\\')), '看图响应不暴露本机媒体路径');
    const onlyVoice = await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0002' });
    ok(onlyVoice.ok === true && onlyVoice.count === 0 && onlyVoice.notes.length === 1, '指定语音 mediaId → 无图如实返回（不是错误）');
    const filtered = await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' });
    ok(filtered.ok === true && filtered.count === 1, '指定 mediaId 过滤正常');
    fails(await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006', chatKey: KEY_FRIEND }), 'WECHAT_INVALID_REQUEST', '看图不接受其它 chatKey');
    fails(await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0002' }), 'WECHAT_NOT_FOUND', '别的会话的消息 msgId → NOT_FOUND（令牌只认自己会话）');
    fails(await call('wx_get_message_images', tokenFriend, { msgId: 'wxmsg-fixture-0006' }), 'WECHAT_NOT_FOUND', '跨会话拿别人的图 → NOT_FOUND');
    fails(await call('wx_get_message_images', tokenOwner, {}), 'WECHAT_INVALID_REQUEST', '缺 msgId → INVALID_REQUEST');
    // 媒体下载失败如实说明，不谎报
    env.helper.state.mediaFail.add('wxmsg-fixture-0006|media-fixture-0001');
    const failedMedia = await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006' });
    ok(failedMedia.ok === true && failedMedia.count === 0 && failedMedia.notes.some((n) => n.includes('获取失败')), '媒体下载失败 → 无图 + 如实 note');
    env.helper.state.mediaFail.delete('wxmsg-fixture-0006|media-fixture-0001');
    // MCP：图片→模型通道（image content block）
    const srv = { tools: new Map(), tool(name, description, shape, handler) { this.tools.set(name, { name, shape, handler }); } };
    registerWechatTools(srv, {
      toolScope: 'wechat', inScope: (n) => mcpToolInScope('wechat', n),
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const data = await service.callTool({ name: body.tool, token: init.headers['x-wechat-session-token'], args: body.args });
        return { ok: true, status: 200, json: async () => data };
      },
    });
    const mcp = await srv.tools.get('wx_get_message_images').handler({ token: tokenOwner, msgId: 'wxmsg-fixture-0006' });
    ok(!mcp.isError && mcp.content.length === 2 && mcp.content[0].type === 'text' && mcp.content[1].type === 'image', 'MCP 返回文本摘要 + image 块（走视觉通道）');
    eq(mcp.content[1].mimeType, 'image/png', 'MCP image 块 mimeType');
    ok(mcp.content[1].data.length > 20 && !JSON.stringify(JSON.parse(mcp.content[0].text)).includes(mcp.content[1].data), '文本摘要不重复内嵌 base64');
    const mcpFail = await srv.tools.get('wx_get_message_images').handler({ token: tokenFriend, msgId: 'wxmsg-fixture-0006' });
    ok(mcpFail.isError === true && JSON.parse(mcpFail.content[0].text).code === 'WECHAT_NOT_FOUND', 'MCP 跨会话看图失败 isError');
    // 审计不含图片数据/令牌/路径
    const auditText = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(auditText.includes('"source":"wx_get_message_images"'), '看图审计记工具名');
    ok(!auditText.includes(tokenOwner) && !auditText.includes(img.images[0].data.slice(0, 40)) && !auditText.includes('wxmsg-fixture-0006'), '审计不含令牌/图片数据/msgId');
  }

  // ── 4. 表情库：语义检索 / 发送 / 收藏 / 来源与安全 ─────────────────────────
  {
    const env = await makeEnv({}, 'stickers');
    const config = makeConfig();
    const { service, clock } = makeService(env.dir, config);
    let tokenOwner = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const tokenFriend = service.issueWechatSessionToken({ key: KEY_FRIEND }).token;
    const call = (name, token, args) => service.callTool({ name, token, args });
    // 空库
    const empty = await call('wx_list_stickers', tokenOwner, { query: '委屈' });
    ok(empty.ok === true && empty.count === 0 && empty.total === 0 && Array.isArray(empty.items), '空表情库如实返回 0 条');
    // 收藏收到的主人的图（fixture image）
    const collected = await call('wx_collect_sticker', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001', meaning: '委屈巴巴地看着你', emotion: 'wronged', keywords: ['委屈', '可怜'] });
    ok(collected.ok === true && collected.duplicate === false && collected.sticker && collected.sticker.no === 1, '收藏收到的图片入库并分配编号 #01');
    eq(collected.sticker.origin, 'wechat-collected', '收藏条目保留来源 origin');
    ok(collected.sticker.sourceMsgHash && collected.sticker.sourceMsgHash.length === 16, '收藏条目保留来源消息摘要（非完整 msgId）');
    ok(!JSON.stringify(collected).includes(env.dir.replace(/\\/g, '\\\\')) && !JSON.stringify(collected).includes('.png'), '收藏响应不回显受管目录/文件路径');
    const stickerFile = fs.readdirSync(path.join(env.dir, 'wechat', 'media', 'stickers')).filter((n) => n.endsWith('.png'));
    eq(stickerFile.length, 1, '收藏写入了微信受管表情目录（1 个 PNG 文件）');
    const again = await call('wx_collect_sticker', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' });
    ok(again.ok === true && again.duplicate === true && again.sticker.id === collected.sticker.id, '重复收藏 → duplicate:true 同一 id，不新增');
    eq(fs.readdirSync(path.join(env.dir, 'wechat', 'media', 'stickers')).filter((n) => n.endsWith('.png')).length, 1, '重复收藏不写新文件');
    fails(await call('wx_collect_sticker', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001', filePath: '/etc/passwd' }), 'WECHAT_INVALID_REQUEST', '收藏不接受路径参数');
    fails(await call('wx_collect_sticker', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0002' }), 'WECHAT_MEDIA_UNSUPPORTED', '语音不能收藏为表情');
    fails(await call('wx_collect_sticker', tokenFriend, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' }), 'WECHAT_NOT_FOUND', '跨会话收藏 → NOT_FOUND');
    // 非图片字节：要如实拒绝
    env.helper.pushMessage(OWNER, { msgId: 'wxmsg-raw-0001', chatId: OWNER, chatType: 'private', senderId: OWNER, senderName: '主人', text: '', timestamp: 1800000099000, mentionedMe: false, quote: null, quotedMe: false, media: [{ mediaId: 'media-raw-0001', type: 'image', mime: 'image/png', sizeBytes: 0, durationMs: 0, width: 0, height: 0 }] });
    env.helper.state.mediaBytes.set('wxmsg-raw-0001|media-raw-0001', Buffer.from('this-is-not-an-image'));
    fails(await call('wx_collect_sticker', tokenOwner, { msgId: 'wxmsg-raw-0001', mediaId: 'media-raw-0001' }), 'WECHAT_MEDIA_UNSUPPORTED', '非图片字节不能收藏');
    fails(await call('wx_send_image', tokenOwner, { msgId: 'wxmsg-raw-0001', mediaId: 'media-raw-0001' }), 'WECHAT_MEDIA_UNSUPPORTED', '非图片字节不能当图片发');
    // 再收藏两张不同内容（尾部字节不同 → sha 不同；PNG 签名仍合法）
    const pngViaClient = await createWechatHelperClient({ dataRoot: env.dir, timeoutMs: 2000 }).getMedia('wxmsg-fixture-0006', 'media-fixture-0001');
    const pngBase = fs.readFileSync(pngViaClient.media.path);
    eq(sniffImageMime(pngBase), 'image/png', '种子使用的 PNG 字节合法');
    const store = createWechatMediaStore({ dataRoot: env.dir, now: () => clock.now });
    const seed2 = store.collectSticker({ buffer: Buffer.concat([pngBase, Buffer.from('a')]), msgId: 'm-a', content: '开心地蹦起来', emotion: 'happy', keywords: ['开心'] });
    ok(seed2.ok === true, '种子表情 2 入库', JSON.stringify(seed2).slice(0, 200));
    const seed3 = store.collectSticker({ buffer: Buffer.concat([pngBase, Buffer.from('b')]), msgId: 'm-b', content: '哼，才没有呢', emotion: 'tsundere', keywords: ['傲娇'] });
    ok(seed3.ok === true, '种子表情 3 入库', JSON.stringify(seed3).slice(0, 200));
    // 语义检索
    const semantic = await call('wx_list_stickers', tokenOwner, { query: '委屈巴巴想哭', limit: 5 });
    ok(semantic.ok === true && semantic.mode === 'semantic' && semantic.total === 3, '语义检索走同一受控库（semantic 模式）');
    ok(semantic.items.length >= 1 && semantic.items[0].emotion === 'wronged', '按意思检索命中委屈表情排前');
    ok(semantic.items[0].ref === '#01' && typeof semantic.items[0].emotionLabel === 'string' && typeof semantic.items[0].content === 'string', '候选带编号 + 说明');
    ok(!JSON.stringify(semantic).includes('file') && !JSON.stringify(semantic).includes('.png') && !JSON.stringify(semantic).includes('http'), '列表只给受控库信息（无文件路径/URL）');
    const happy = await call('wx_list_stickers', tokenOwner, { meaning: '好开心哈哈哈' });
    ok(happy.ok === true && happy.items.length >= 1 && happy.items[0].emotion === 'happy', 'meaning 别名 + 语义命中开心表情');
    fails(await call('wx_list_stickers', tokenOwner, { limit: 999 }), 'WECHAT_INVALID_REQUEST', 'limit 越界报错');
    // 发送表情：按编号 → 走同一发送链
    const sent = await call('wx_send_sticker', tokenOwner, { ref: '#01' });
    ok(sent.ok === true && sent.sent === 1 && sent.bubbles === 1 && sent.channel === 'bg-window' && sent.foregroundTouched === false, '按编号 #01 发一张表情成功');
    ok(sent.sticker && sent.sticker.id === collected.sticker.id && sent.sticker.ref === '#01', '结果回显表情引用（不含路径）');
    const sentEntry = env.helper.getSent().at(-1);
    eq(sentEntry.kind, 'sticker', 'helper 收到 kind=sticker');
    const sentReal = fs.realpathSync(sentEntry.filePath);
    ok(sentReal.startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'stickers')) + path.sep), '发给 helper 的文件是受管表情目录里的真实文件');
    ok(!JSON.stringify(sent).includes('stickers') && !JSON.stringify(sent).includes('.png'), '发送结果不暴露本机路径');
    // 发送表情：拒绝任意路径 / 不存在的编号 / 注入
    for (const badRef of ['/etc/passwd', '..\\..\\secret.png', 'stickers/../../x']) {
      fails(await call('wx_send_sticker', tokenOwner, { ref: badRef }), 'WECHAT_INVALID_REQUEST', `表情引用含路径 → INVALID_REQUEST（${badRef}）`);
    }
    fails(await call('wx_send_sticker', tokenOwner, { ref: '#99' }), 'WECHAT_NOT_FOUND', '不存在的表情编号 → NOT_FOUND');
    fails(await call('wx_send_sticker', tokenOwner, { ref: '#01', filePath: sentEntry.filePath }), 'WECHAT_INVALID_REQUEST', 'wx_send_sticker 不接受 filePath');
    // 三名单 / 令牌账号
    fails(await call('wx_send_sticker', tokenOwner, { ref: '#01', chatKey: `wechat:${ACCOUNT}:private:${STRANGER}` }), 'WECHAT_NOT_WHITELISTED', '非白名单会话发送表情被拒');
    fails(await call('wx_send_sticker', tokenOwner, { ref: '#01', chatKey: `wechat:wxid_other_bot:private:${OWNER}` }), 'WECHAT_ACCOUNT_MISMATCH', '跨账号会话被拒');
    // 同账号令牌按三名单可达管理员私聊（管理员私聊始终允许；与 wx_send_message 同源）
    const crossAllowed = await call('wx_send_sticker', tokenFriend, { ref: '#01', chatKey: KEY_OWNER });
    ok(crossAllowed.ok === true, '同账号令牌按三名单可发到管理员私聊（管理员私聊始终允许）');
    // 黑名单优先
    const blackCfg = makeConfig({ deny: { users: [FRIEND] } });
    const { service: blackSvc } = makeService(env.dir, blackCfg, { helper: env.helper });
    const blackToken = blackSvc.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const beforeBlack = env.helper.getSent().length;
    fails(await blackSvc.callTool({ name: 'wx_send_sticker', token: blackToken, args: { ref: '#01', chatKey: KEY_FRIEND } }), 'WECHAT_BLACKLISTED', '黑名单会话被拒（黑名单最先生效）');
    eq(env.helper.getSent().length, beforeBlack, '黑名单拦截不发送');
    // 朋友圈开关不影响表情发送；stickers.semantic=false → 关键词模式
    const kwCfg = makeConfig({ stickers: { semantic: false, autoCollect: false } });
    const { service: kwSvc } = makeService(env.dir, kwCfg, { helper: env.helper });
    const kwToken = kwSvc.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const kwList = await kwSvc.callTool({ name: 'wx_list_stickers', token: kwToken, args: { query: '委屈' } });
    ok(kwList.ok === true && kwList.mode === 'keyword' && kwList.semanticEnabled === false && kwList.items.length >= 1, 'stickers.semantic=false → 关键词模式（仍可用）');
    // 同一 dataRoot 的令牌存储是共享文件：上面两个新服务重签过 KEY_OWNER 的令牌，回到原服务前重签一次当前令牌。
    tokenOwner = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    // 自动收藏默认关：没有任何自动收藏路径（只读/发送不会新增收藏条目）
    const countBefore = store.loadStickers().entries.length;
    await call('wx_get_message_images', tokenOwner, { msgId: 'wxmsg-fixture-0006' });
    await call('wx_send_image', tokenOwner, { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' });
    eq(store.loadStickers().entries.length, countBefore, 'stickers.autoCollect 默认关：看图/发图不会自动收藏');
    // helper 明确拒绝表情发送 → 如实返回，不谎报
    env.helper.queueSend({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '真实通道未开放表情发送', hint: '如实告知用户' });
    const denied = await call('wx_send_sticker', tokenOwner, { ref: '#01' });
    ok(denied.ok === false && denied.code === 'WECHAT_FEATURE_DISABLED' && denied.failed === 1 && denied.results[0].status === 'failed', 'helper FEATURE_DISABLED → 单条如实失败', JSON.stringify(denied).slice(0, 400));
    // helper 结果未知 → unknown，且 processWechatOutbox 不重发
    env.helper.queueSend('fail-send-unknown');
    const unknown = await call('wx_send_sticker', tokenOwner, { ref: '#02' });
    ok(unknown.ok === false && unknown.code === 'WECHAT_SEND_UNKNOWN' && unknown.results[0].status === 'unknown', 'helper SEND_UNKNOWN → status unknown（不谎报 sent）');
    const sentBeforeOutbox = env.helper.getSent().length;
    clock.advance(5000);
    const ob = await service.processWechatOutbox();
    eq(env.helper.getSent().length, sentBeforeOutbox, 'processWechatOutbox 不重发 unknown 的媒体条目');
    eq(ob.unknown >= 0 && service.outbox.list().at(-1).status, 'unknown', 'unknown 条目保持终态');
    // 审计：含事件但不含路径/正文
    const auditLines = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    ok(auditLines.some((l) => l.source === 'wx_send_sticker' && l.ok === true && l.sent === 1), '发送表情写审计');
    ok(auditLines.some((l) => l.source === 'wx_send_sticker' && l.ok === false && l.code === 'WECHAT_FEATURE_DISABLED'), '失败写审计错误码');
    const auditAll = JSON.stringify(auditLines);
    ok(!auditAll.includes(tokenOwner) && !auditAll.includes(env.dir.replace(/\\/g, '\\\\')) && !auditAll.includes('.png') && !auditAll.includes('委屈巴巴') && !auditAll.includes('wxmsg-fixture-0006'), '表情审计不含令牌/路径/正文/msgId');
  }

  // ── 5. wx_send_image：受控图片库 / 收到媒体 / 路径拒绝 / 重试语义 ────────────
  {
    const env = await makeEnv({}, 'sendimage');
    const config = makeConfig();
    const { service, clock } = makeService(env.dir, config);
    const tokenOwner = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const call = (name, args) => service.callTool({ name, token: tokenOwner, args });
    const media = await createWechatHelperClient({ dataRoot: env.dir, timeoutMs: 2000 }).getMedia('wxmsg-fixture-0006', 'media-fixture-0001');
    const png = fs.readFileSync(media.media.path);
    const store = createWechatMediaStore({ dataRoot: env.dir, now: () => clock.now });
    const added = store.addImage({ buffer: png, desc: '测试图' });
    ok(added.ok === true && added.entry.id.startsWith('wxi_'), '受控图片库入库成功（维护/测试入口，不注册为模型工具）');
    const imgId = added.entry.id;
    // 来源 a：图片库 id
    const lib = await call('wx_send_image', { imageId: imgId });
    ok(lib.ok === true && lib.sent === 1 && lib.source === 'library' && lib.channel === 'bg-window', '按受控图片库 imageId 发图成功');
    const libEntry = env.helper.getSent().at(-1);
    eq(libEntry.kind, 'image', 'helper 收到 kind=image');
    ok(fs.realpathSync(libEntry.filePath).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'images')) + path.sep), '发给 helper 的文件位于受管图片库目录');
    // 来源 b：当前会话收到的图片
    const rec = await call('wx_send_image', { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' });
    ok(rec.ok === true && rec.sent === 1 && rec.source === 'received', '按当前会话收到的图片 msgId+mediaId 发图成功');
    const recEntry = env.helper.getSent().at(-1);
    ok(fs.realpathSync(recEntry.filePath).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'received')) + path.sep), '收到媒体复制到受管 received 目录再发');
    // 负例：任意路径 / 不存在 id / 二义 / 缺来源 / 跨会话
    for (const arg of [{ filePath: libEntry.filePath }, { path: 'C:\\Windows\\win.ini' }, { url: 'http://x/y.png' }, { imageId: imgId, filePath: libEntry.filePath }]) {
      fails(await call('wx_send_image', arg), 'WECHAT_INVALID_REQUEST', `wx_send_image 拒绝路径/URL 参数（${Object.keys(arg).join(',')}）`);
    }
    fails(await call('wx_send_image', { imageId: 'wxi_doesnotexist000' }), 'WECHAT_NOT_FOUND', '不存在的 imageId → NOT_FOUND');
    fails(await call('wx_send_image', {}), 'WECHAT_INVALID_REQUEST', '没有任何受控来源 → INVALID_REQUEST');
    fails(await call('wx_send_image', { imageId: imgId, msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' }), 'WECHAT_INVALID_REQUEST', 'imageId 与 msgId+mediaId 不能同时给');
    fails(await call('wx_send_image', { msgId: 'wxmsg-fixture-0006' }), 'WECHAT_INVALID_REQUEST', '缺 mediaId → INVALID_REQUEST');
    fails(await call('wx_send_image', { msgId: 'wxmsg-fixture-0002', mediaId: 'media-fixture-0001' }), 'WECHAT_NOT_FOUND', '别的会话消息的图 → NOT_FOUND');
    fails(await call('wx_send_image', { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0002' }), 'WECHAT_MEDIA_UNSUPPORTED', '语音 mediaId 不能当图片发');
    const sentBefore = env.helper.getSent().length;
    fails(await call('wx_send_image', { imageId: imgId, chatKey: `wechat:${ACCOUNT}:private:${STRANGER}` }), 'WECHAT_NOT_WHITELISTED', '非白名单会话发图被拒');
    eq(env.helper.getSent().length, sentBefore, '所有被拒的 wx_send_image 都没有真正发送');
    // helper 明确拒绝（真实通道表情/语音 FEATURE_DISABLED 同语义）
    env.helper.queueSend({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '图片发送未开放', hint: '如实' });
    const denied = await call('wx_send_image', { imageId: imgId });
    ok(denied.ok === false && denied.code === 'WECHAT_FEATURE_DISABLED' && denied.failed === 1, 'helper 明确拒绝图片 → 如实失败');
    // 媒体 outbox：HELPER_NOT_RUNNING（未派发）可重试；payload 只存受管路径；同 clientMsgId 重试成功
    env.helper.setHealth({ ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: 'mock 离线', hint: '稍后重试' });
    clock.advance(1000);
    const offline = await call('wx_send_image', { imageId: imgId });
    ok(offline.ok === false && offline.code === 'WECHAT_HELPER_NOT_RUNNING' && offline.retryScheduled === true && offline.results[0].status === 'retry_wait', 'helper 离线 → 媒体条目 retry_wait（未派发才重试）');
    const payloadRead = JSON.parse(fs.readFileSync(path.join(env.dir, 'wechat', 'outbox-payloads.json'), 'utf8'));
    const pendingPayload = Object.values(payloadRead.payloads).find((p) => p && p.kind === 'image');
    ok(pendingPayload && fs.realpathSync(pendingPayload.filePath).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'images')) + path.sep), 'outbox payload 只存受管图片库真实路径（服务端解析，非客户端入参）');
    const metaRead = JSON.parse(fs.readFileSync(path.join(env.dir, 'wechat', 'outbox.json'), 'utf8'));
    const pendingMeta = metaRead.entries.find((e) => e.kind === 'image' && e.status === 'retry_wait');
    ok(pendingMeta && pendingMeta.clientMsgId === offline.results[0].clientMsgId && !('textHash' in pendingMeta), 'outbox 元数据记 kind=image 与幂等键，无正文哈希');
    env.helper.setHealth({ ok: true, code: '', error: '', hint: '' });
    clock.advance(500);
    const retried = await service.processWechatOutbox();
    ok(retried.ok === true && retried.sent >= 1, '恢复后 processWechatOutbox 用同一 clientMsgId 重试媒体成功');
    ok(env.helper.getSent().some((s) => s.clientMsgId === offline.results[0].clientMsgId && s.kind === 'image'), '重试复用原 clientMsgId（helper 幂等）');
    // 审计无路径/令牌
    const text = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(!text.includes(tokenOwner) && !text.includes(env.dir.replace(/\\/g, '\\\\')) && !text.includes('.png') && !text.includes('wxmsg-fixture-0006'), '发图审计不含令牌/受管路径/正文/msgId');
  }

  console.log(`✅ test-wechat-rich-tools 通过（${checks} 项断言）`);
} finally {
  for (const h of helpers) { try { await h.stop(); } catch { /* ignore */ } }
  const base = fs.realpathSync(os.tmpdir());
  for (const dir of tempDirs) {
    const real = fs.realpathSync(dir);
    if (path.dirname(real) === base && path.basename(real).startsWith('genzai-s6-rich-')) fs.rmSync(real, { recursive: true, force: true });
  }
}
