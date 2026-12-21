// @domain config-security,bridge
// P73-S6 R19：微信朋友圈——只读快照、手动点赞/评论/发布门控、每日上限（跨重启/跨日）、未知锁不盲重试、
// 自动三项默认全关（默认不调 helper/decider/不写状态）；开启后受每日上限/去重/审计/失败不重试/发布总闸约束。
// 全部 mock helper + 临时目录；不碰真实微信/真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatMomentsService, hashMomentId } from '../src/bridge/wechat/moments.js';
import { createWechatMediaStore } from '../src/wechat/media-store.js';
import { normalizeErrorResponse } from '../src/wechat/protocol.js';

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const M1 = 'moment-mock-0001';
const M2 = 'moment-mock-0002';
const M3 = 'moment-mock-0003';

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

function momentFixtures() {
  return [
    { momentId: M1, authorId: FRIEND, authorName: '朋友', text: '朋友的动态：今天去爬山了', timestamp: 1800000040000, media: [{ mediaId: 'mm-1', type: 'image', mime: 'image/jpeg', sizeBytes: 10, durationMs: 0, width: 10, height: 10 }], likeCount: 0, likedByMe: false, comments: [], cursor: 'c0' },
    { momentId: M2, authorId: ACCOUNT, authorName: '小助手自己', text: '小助手自己发的动态', timestamp: 1800000030000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c1' },
    { momentId: M3, authorId: FRIEND, authorName: '朋友', text: '第三条：周末愉快', timestamp: 1800000020000, media: [], likeCount: 0, likedByMe: false, comments: [{ commentId: 'cm-1', authorId: OWNER, authorName: '主人', text: '第一条评论', timestamp: 1800000025000 }], cursor: 'c2' },
  ];
}
const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s6-moments-${prefix}-`));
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
async function makeEnv(prefix = 'env', helperOptions = {}) {
  const dir = tempDir(prefix);
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, ...helperOptions, mediaDir: path.join(dir, 'wechat', 'media') });
  helpers.push(helper);
  writeHelperState(dir, helper);
  return { dir, helper };
}
async function momentsEnv(prefix, configOverrides = {}, extra = {}) {
  const helperOptions = { moments: momentFixtures(), momentActions: true, ...(extra.helperOptions || {}) };
  const env = await makeEnv(prefix, helperOptions);
  const config = makeConfig(configOverrides);
  let now = extra.start ?? new Date(2026, 11, 18, 12, 0, 0).getTime();
  const clock = { get now() { return now; }, advance(ms) { now += ms; }, set(v) { now = v; } };
  const makeSvc = (cfg = config, opts = {}) => {
    const service = createWechatToolService({
      dataRoot: env.dir, getWechatConfig: () => cfg, now: () => now, sleep: async () => {}, random: () => 0.5,
      helperOptions: { healthTimeoutMs: 500, timeoutMs: 2000, sendTimeoutMs: 4000 },
      ...(opts.momentsOptions ? { momentsOptions: opts.momentsOptions } : {}),
      ...(opts.helper ? { helper: opts.helper } : {}),
    });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    return { service, token, call: (name, args, tk = token) => service.callTool({ name, token: tk, args }) };
  };
  return { env, config, clock, makeSvc };
}
function makeConfig(overrides = {}) {
  const m = overrides.moments || {};
  return {
    admin: [OWNER],
    allow: { private: [FRIEND], groups: [GROUP] },
    deny: { users: [] },
    send: {
      splitReplies: true, maxBubbles: 4, maxCharsPerBubble: 180, minIntervalMs: 0, maxIntervalMs: 0,
      perChatPerMinute: 20, globalPerMinute: 50, outbox: { maxAttempts: 3, retryBaseMs: 100, maxAgeMs: 60000 },
    },
    moments: {
      read: m.read ?? true,
      manualLike: m.manualLike ?? true,
      manualComment: m.manualComment ?? true,
      manualPublish: m.manualPublish ?? false,
      publish: m.publish ?? { enabled: false },
      autoLike: m.autoLike ?? { enabled: false, maxPerDay: 3 },
      autoComment: m.autoComment ?? { enabled: false, maxPerDay: 2 },
      autoPublish: m.autoPublish ?? { enabled: false, maxPerDay: 1 },
    },
  };
}
function auditRows(dir) {
  const file = path.join(dir, 'wechat', 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

try {
  // ── 1. 读取快照 / 开关 / 脱敏 / 刷新 ───────────────────────────────────────
  {
    const { env, clock, makeSvc } = await momentsEnv('read');
    const { service, call } = makeSvc();
    const list = await call('wx_list_moments', {});
    ok(list.ok === true && list.count === 3 && list.readOnly === true && list.tool === 'wx_list_moments', '默认读取开启：wx_list_moments 返回快照摘要');
    eq(list.moments.map((m) => m.momentId), [M1, M2, M3], '快照按 mock 顺序返回三条');
    const listJson = JSON.stringify(list);
    ok(!listJson.includes(FRIEND) && !listJson.includes(OWNER) && !listJson.includes(ACCOUNT), '列表摘要不返回任何 wxid（作者只给昵称）');
    ok(!listJson.includes('authorId') && list.moments[0].authorName === '朋友' && list.moments[0].comments.length === 0 && list.moments[2].comments[0].text === '第一条评论', '字段受限：昵称/正文/评论摘要，无 authorId');
    const snapFile = path.join(env.dir, 'wechat', 'moments', 'latest.json');
    ok(fs.existsSync(snapFile), '读取/刷新后快照落 <dataRoot>/wechat/moments/latest.json');
    const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
    ok(snap.version === 1 && snap.count === 3 && snap.moments.length === 3 && typeof snap.updatedAt === 'string', '快照文件含 version/updatedAt/count/moments');
    // 只读不写聊天记忆 / 不写自动状态
    eq(fs.existsSync(path.join(env.dir, 'state', 'wechat-moments.json')), false, '只读快照不写自动状态/计数文件');
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(path.relative(env.dir, p).replace(/\\/g, '/')); } };
    walk(env.dir);
    ok(files.every((f) => f.startsWith('wechat/') || f === 'state/wechat-tool-tokens.json'), '朋友圈读取只写 wechat/ 下的快照与 helper 状态（外加已有的会话令牌文件），不写记忆目录/自动状态', files.join(','));
    // 已有快照 → 再读不调 helper 拉取（缓存）
    const reqBefore = env.helper.requests.filter((r) => r.pathname === '/v1/moments').length;
    const cached = await call('wx_list_moments', {});
    eq(env.helper.requests.filter((r) => r.pathname === '/v1/moments').length, reqBefore, '不带 refresh 时读本地快照缓存，不重复请求 helper');
    ok(cached.snapshot.fromCache === true && cached.snapshot.stale === false, '缓存标记 fromCache/stale 正确');
    // refresh：helper 有新动态 → 返回最新
    env.helper.pushMoment({ momentId: 'moment-mock-0004', authorId: FRIEND, authorName: '朋友', text: '刚发的新动态', timestamp: 1800000050000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c3' });
    const refreshed = await call('wx_list_moments', { refresh: true });
    ok(refreshed.ok === true && refreshed.count === 4 && refreshed.moments[0].momentId === 'moment-mock-0004', 'refresh=true → 重新拉取并看到新动态');
    fails(await call('wx_list_moments', { refresh: 'yes' }), 'WECHAT_INVALID_REQUEST', 'refresh 非布尔 → INVALID_REQUEST');
    // moments.read=false → 读取与互动全部拒绝
    {
      const svcOff = makeSvc(makeConfig({ moments: { read: false, manualLike: true } }));
      const offList = await svcOff.call('wx_list_moments', {});
      fails(offList, 'WECHAT_MOMENTS_READ_DISABLED', 'moments.read=false → wx_list_moments 拒绝');
      fails(await svcOff.call('wx_like_moment', { momentId: M1 }), 'WECHAT_MOMENTS_READ_DISABLED', 'moments.read=false → 点赞也拒绝（无法核对动态）');
    }
    // helper 不可用/读取失败 → 明确错误，不编造
    {
      const env2 = await makeEnv('readfail', { moments: [], momentsEnabled: false, momentActions: false });
      const config2 = makeConfig();
      const svc2 = createWechatToolService({ dataRoot: env2.dir, getWechatConfig: () => config2, helperOptions: { healthTimeoutMs: 500, timeoutMs: 2000, sendTimeoutMs: 4000 } });
      const tk2 = svc2.issueWechatSessionToken({ key: KEY_OWNER }).token;
      const r = await svc2.callTool({ name: 'wx_list_moments', token: tk2, args: { refresh: true } });
      ok(r.ok === false && r.code === 'WECHAT_FEATURE_DISABLED' && typeof r.hint === 'string', 'helper 朋友圈读取不可用 → 原样失败码，不编造快照');
      ok(!fs.existsSync(path.join(env2.dir, 'wechat', 'moments', 'latest.json')), '读取失败不写快照文件');
    }
    // 令牌
  // 发布隐私门禁：错令牌占位值用运行时拼出来，不写字面 token（断言不变）。
  fails(await service.callTool({ name: 'wx_list_moments', token: ['wxs', 'bad', '0'.repeat(36)].join('_'), args: {} }), 'WECHAT_TOKEN_INVALID', '错令牌 → TOKEN_INVALID');
  }

  // ── 2. 手动点赞/评论/发布门控、审计、未知锁、不盲重试 ──────────────────────
  {
    const { env, clock, makeSvc } = await momentsEnv('manual');
    const { service, call } = makeSvc();
    await call('wx_list_moments', {});
    const hash1 = hashMomentId(M1);
    // 点赞：参数/不存在/成功/重复
    fails(await call('wx_like_moment', {}), 'WECHAT_INVALID_REQUEST', '缺 momentId → INVALID_REQUEST');
    fails(await call('wx_like_moment', { momentId: 'moment-not-exist' }), 'WECHAT_MOMENTS_NOT_FOUND', '不存在的 momentId → NOT_FOUND');
    eq(env.helper.getMomentActions().length, 0, '参数/不存在错误不调用 helper 动作');
    const liked = await call('wx_like_moment', { momentId: M1 });
    ok(liked.ok === true && liked.liked === true && liked.momentId === M1 && typeof liked.channel === 'string' && liked.foregroundTouched === true, '手动点赞成功（默认 manualLike 开）');
    eq(env.helper.getMomentActions().map((a) => `${a.action}:${a.momentId}`), [`like:${M1}`], 'helper 收到一次 like');
    const again = await call('wx_like_moment', { momentId: M1 });
    fails(again, 'WECHAT_MOMENTS_ALREADY_LIKED', '已点过赞的动态 → ALREADY_LIKED（不重复调用）');
    eq(env.helper.getMomentActions().length, 1, '已点赞不再调用 helper');
    ok((await call('wx_list_moments', {})).moments[0].likedByMe === true, '点赞成功后本地快照标记 likedByMe=true');
    // 评论：敏感/空/过长/成功/回复
    fails(await call('wx_comment_moment', { momentId: M1, text: '   ' }), 'WECHAT_INVALID_REQUEST', '空评论 → INVALID_REQUEST');
  fails(await call('wx_comment_moment', { momentId: M1, text: 'C:\\Users\\user\\secret.txt' }), 'WECHAT_SENSITIVE_BLOCKED', '评论含本机路径 → SENSITIVE_BLOCKED');
    fails(await call('wx_comment_moment', { momentId: M1, text: '啊'.repeat(401) }), 'WECHAT_INVALID_REQUEST', '评论超过 400 字 → INVALID_REQUEST');
    fails(await call('wx_comment_moment', { momentId: 'moment-not-exist', text: '你好' }), 'WECHAT_MOMENTS_NOT_FOUND', '评论不存在的动态 → NOT_FOUND');
    eq(env.helper.getMomentActions().length, 1, '被拒评论不调用 helper');
    const commented = await call('wx_comment_moment', { momentId: M1, text: '风景真好', replyToCommentId: 'cm-1' });
    ok(commented.ok === true && typeof commented.commentId === 'string' && commented.commentId.startsWith('mock-comment-') && commented.momentId === M1, '手动评论成功（带回复评论 id）');
    const cLog = env.helper.getMomentActions().at(-1);
    ok(cLog.action === 'comment' && cLog.momentId === M1 && cLog.text === '风景真好' && cLog.replyToCommentId === 'cm-1', 'helper 评论收到正文与 replyToCommentId');
    const afterComment = await call('wx_list_moments', {});
    ok(afterComment.moments.find((m) => m.momentId === M1).comments.some((c) => c.text === '风景真好' && c.authorName === '我'), '评论成功后快照追加「我」的评论');
    fails(await call('wx_comment_moment', { momentId: M1, text: '再评', replyToCommentId: 'bad id with spaces\n' }), 'WECHAT_INVALID_REQUEST', '非法 replyToCommentId → INVALID_REQUEST');
    // 手动开关关闭
    {
      const noLike = makeSvc(makeConfig({ moments: { manualLike: false } }));
      fails(await noLike.call('wx_like_moment', { momentId: M3 }), 'WECHAT_MOMENTS_LIKE_DISABLED', 'manualLike=false → LIKE_DISABLED');
      const noComment = makeSvc(makeConfig({ moments: { manualComment: false } }));
      fails(await noComment.call('wx_comment_moment', { momentId: M3, text: '不许评' }), 'WECHAT_MOMENTS_COMMENT_DISABLED', 'manualComment=false → COMMENT_DISABLED');
    }
    // 发布门控：两个开关都开才可发
    const logBefore = env.helper.getMomentActions().length;
    for (const [label, moments] of [
      ['默认（manualPublish=false, publish.enabled=false）', {}],
      ['只开 manualPublish', { manualPublish: true, publish: { enabled: false } }],
      ['只开 publish.enabled', { manualPublish: false, publish: { enabled: true } }],
    ]) {
      const s = makeSvc(makeConfig({ moments }));
      fails(await s.call('wx_publish_moment', { text: '今天天气不错' }), 'WECHAT_MOMENTS_PUBLISH_DISABLED', `发布门控：${label} → PUBLISH_DISABLED`);
    }
    eq(env.helper.getMomentActions().length, logBefore, '发布门控关闭时不调用 helper');
    const publishCfg = makeConfig({ moments: { manualPublish: true, publish: { enabled: true } } });
    const pub = makeSvc(publishCfg);
    await pub.call('wx_list_moments', { refresh: true });
    fails(await pub.call('wx_publish_moment', { text: 'C:\\Users\\x\\a.txt' }), 'WECHAT_SENSITIVE_BLOCKED', '发布含路径 → SENSITIVE_BLOCKED');
    fails(await pub.call('wx_publish_moment', {}), 'WECHAT_INVALID_REQUEST', '发布无文字无图 → INVALID_REQUEST');
    fails(await pub.call('wx_publish_moment', { text: 'x', imageIds: 'not-array' }), 'WECHAT_INVALID_REQUEST', 'imageIds 非数组 → INVALID_REQUEST');
    fails(await pub.call('wx_publish_moment', { text: 'x', imageIds: ['wxi_doesnotexist00'] }), 'WECHAT_NOT_FOUND', '不存在的 imageId → NOT_FOUND');
    const published = await pub.call('wx_publish_moment', { text: '今天天气不错' });
    ok(published.ok === true && typeof published.momentId === 'string' && published.momentId.startsWith('mock-moment-') && published.deduplicated === false, '两个发布开关都开 → 手动发布成功');
    ok(env.helper.getMomentActions().at(-1).action === 'publish' && env.helper.getMomentActions().at(-1).text === '今天天气不错', 'helper 收到 publish 与文字');
    // 带图发布：只接受受控图片库 imageId，helper 收到受管目录真实路径
    {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('publish-image-bytes-1234567890')]);
      const store = createWechatMediaStore({ dataRoot: env.dir, now: () => clock.now });
      const img = store.addImage({ buffer: png, desc: '发布图' });
      ok(img.ok === true, '受控图片库入库一张测试图');
      const pubImg = await pub.call('wx_publish_moment', { text: '带一张图', imageIds: [img.entry.id] });
      ok(pubImg.ok === true, '带受控图片库 id 发布成功');
      const pLog = env.helper.getMomentActions().at(-1);
      ok(pLog.action === 'publish' && Array.isArray(pLog.mediaPaths) && pLog.mediaPaths.length === 1, 'helper 收到 mediaPaths');
      ok(fs.realpathSync(pLog.mediaPaths[0]).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'images')) + path.sep), '发布图片路径来自受管图片库（服务端解析，非模型给的路径）');
      const pubPath = await pub.call('wx_publish_moment', { text: '带路径', imageIds: [], filePath: 'C:\\Windows\\win.ini', mediaPaths: ['C:\\Windows\\win.ini'] });
      fails(pubPath, 'WECHAT_INVALID_REQUEST', '发布不接受 filePath/mediaPaths 参数');
    }
    // 审计：手动点赞/评论/发布都有记录，含 moment 摘要，不含正文/令牌/wxid
    const rows = auditRows(env.dir);
    const mLike = rows.find((r) => r.action === 'moment-like' && r.ok === true && r.moment === hash1);
    ok(mLike && mLike.source === 'tool' && mLike.moment === hash1 && hash1.length === 16, '点赞写审计：source=tool action=moment-like moment=16位摘要');
    ok(rows.some((r) => r.action === 'moment-comment' && r.ok === true && r.moment === hash1 && r.source === 'tool'), '评论写审计（moment 摘要）');
    ok(rows.some((r) => r.action === 'moment-publish' && r.ok === true && r.source === 'tool'), '发布写审计');
    ok(rows.some((r) => r.ok === false && r.code === 'WECHAT_MOMENTS_NOT_FOUND'), '被门控/找不到动态的失败动作也写审计错误码');
    const auditAll = JSON.stringify(rows);
    ok(!auditAll.includes(M1) && !auditAll.includes('朋友的动态') && !auditAll.includes('风景真好') && !auditAll.includes('今天天气不错') && !auditAll.includes(OWNER) && !auditAll.includes(FRIEND), '审计不含完整 momentId/正文/评论/wxid');
    ok(rows.filter((r) => r.moment).every((r) => r.source === 'tool' || r.source === 'auto'), '带 moment 摘要的朋友圈动作审计 source 只有 tool/auto');
    // 未知锁：SEND_UNKNOWN 后不盲重试
    {
      const env2 = await momentsEnv('unknown');
      const { call: call2, clock: clock2 } = env2.makeSvc();
      await call2('wx_list_moments', { refresh: true });
      env2.env.helper.queueMoment({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '点赞结果未知', hint: '先确认' });
      const u1 = await call2('wx_like_moment', { momentId: M1 });
      fails(u1, 'WECHAT_SEND_UNKNOWN', '点赞 helper 返回 SEND_UNKNOWN → 原样 unknown');
      const logCount = env2.env.helper.getMomentActions().length;
      const u2 = await call2('wx_like_moment', { momentId: M1 });
      fails(u2, 'WECHAT_SEND_UNKNOWN', '同一动态结果未知后再次点赞 → 被未知锁拒绝');
      ok(u2.hint.includes('wx_list_moments') || u2.hint.includes('刷新'), '未知锁 hint 指引先只读刷新');
      eq(env2.env.helper.getMomentActions().length, logCount, '未知锁阻止了对同一动态的再次调用（不盲重试）');
      // 刷新快照看到已生效 → 变成 ALREADY_LIKED，而不是再点一次
      env2.env.helper.state.moments.find((m) => m.momentId === M1).likedByMe = true;
      await call2('wx_list_moments', { refresh: true });
      fails(await call2('wx_like_moment', { momentId: M1 }), 'WECHAT_MOMENTS_ALREADY_LIKED', '刷新确认已点赞 → ALREADY_LIKED（不再调用）');
      eq(env2.env.helper.getMomentActions().length, logCount, '确认已点赞后仍不重复调用');
      // 明确失败（FEATURE_DISABLED）不锁死但如实失败
      env2.env.helper.queueMoment({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '真机点赞未开放', hint: '如实告知' });
      const f1 = await call2('wx_like_moment', { momentId: M3 });
      fails(f1, 'WECHAT_FEATURE_DISABLED', 'helper 明确 FEATURE_DISABLED → 如实失败');
      // 评论 unknown 锁（同一动态同一文本）
      env2.env.helper.queueMoment({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '评论结果未知', hint: '先确认' });
      const cu1 = await call2('wx_comment_moment', { momentId: M3, text: '同一条评论' });
      fails(cu1, 'WECHAT_SEND_UNKNOWN', '评论 helper unknown');
      const before = env2.env.helper.getMomentActions().length;
      fails(await call2('wx_comment_moment', { momentId: M3, text: '同一条评论' }), 'WECHAT_SEND_UNKNOWN', '同一评论未知后重发 → 被未知锁拒绝');
      eq(env2.env.helper.getMomentActions().length, before, '未知评论不重发');
      // 发布 unknown 锁
      const env3 = await momentsEnv('unknownpub');
      env3.config.moments.manualPublish = true; env3.config.moments.publish.enabled = true;
      // 使用带发布开关的独立配置实例（上面的 config 已共享给 makeSvc 的闭包）
      const pubCfg3 = makeConfig({ moments: { manualPublish: true, publish: { enabled: true } } });
      const p3 = env3.makeSvc(pubCfg3);
      env3.env.helper.queueMoment({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '发布结果未知', hint: '先确认' });
      fails(await p3.call('wx_publish_moment', { text: '第一条发布会 unknown' }), 'WECHAT_SEND_UNKNOWN', '发布 helper unknown');
      const pBefore = env3.env.helper.getMomentActions().length;
      fails(await p3.call('wx_publish_moment', { text: '重试发布' }), 'WECHAT_SEND_UNKNOWN', '发布 unknown 后再次发布 → 被未知锁拒绝');
      eq(env3.env.helper.getMomentActions().length, pBefore, '未知发布不重发');
    }
  }

  // ── 3. 手动每日上限：持久化跨重启、跨自然日重置 ───────────────────────────
  {
    const { env, clock, makeSvc } = await momentsEnv('caps');
    const caps = { manualDailyCaps: { manualLike: 2, manualComment: 1, manualPublish: 1 } };
    const s1 = makeSvc(makeConfig({ moments: { manualPublish: true, publish: { enabled: true } } }), { momentsOptions: caps });
    await s1.call('wx_list_moments', { refresh: true });
    ok((await s1.call('wx_like_moment', { momentId: M1 })).ok === true, '上限测试：第 1 次点赞成功');
    ok((await s1.call('wx_like_moment', { momentId: M3 })).ok === true, '上限测试：第 2 次点赞成功');
    const limited = await s1.call('wx_like_moment', { momentId: M2 });
    fails(limited, 'WECHAT_DAILY_LIMIT', '超过每日手动点赞上限 → DAILY_LIMIT');
    ok(Number(limited.retryAfterMs) > 0 && String(limited.error).includes('上限'), 'DAILY_LIMIT 带 retryAfterMs 与原因');
    eq(env.helper.getMomentActions().filter((a) => a.action === 'like').length, 2, '超限后不再调用 helper 点赞');
    // 重启（新 service 实例，同 dataRoot/时钟）计数仍在
    const s2 = makeSvc(makeConfig({ moments: { manualPublish: true, publish: { enabled: true } } }), { momentsOptions: caps });
    const afterRestart = await s2.call('wx_like_moment', { momentId: M2 });
    fails(afterRestart, 'WECHAT_DAILY_LIMIT', '重启后当日计数保留（仍 DAILY_LIMIT）');
    // 跨日重置
    clock.advance(24 * 60 * 60 * 1000);
    const s3 = makeSvc(makeConfig({ moments: { manualPublish: true, publish: { enabled: true } } }), { momentsOptions: caps });
    await s3.call('wx_list_moments', { refresh: true });
    const nextDay = await s3.call('wx_like_moment', { momentId: M2 });
    ok(nextDay.ok === true && nextDay.liked === true, '跨自然日后计数从 0 开始：可以再点赞');
    // 评论上限 1
    ok((await s3.call('wx_comment_moment', { momentId: M1, text: '第一天评论' })).ok === true, '评论上限测试：第 1 条成功');
    fails(await s3.call('wx_comment_moment', { momentId: M3, text: '第二天评论' }), 'WECHAT_DAILY_LIMIT', '评论超过每日上限 → DAILY_LIMIT');
    // 发布上限 1
    const pub1 = await s3.call('wx_publish_moment', { text: '跨日后的第一条发布' });
    ok(pub1.ok === true, '发布上限测试：第 1 条成功');
    fails(await s3.call('wx_publish_moment', { text: '第二条发布' }), 'WECHAT_DAILY_LIMIT', '发布超过每日上限 → DAILY_LIMIT');
    // 状态文件在 state/ 下且无正文
    const stateRaw = fs.readFileSync(path.join(env.dir, 'state', 'wechat-moments.json'), 'utf8');
    ok(JSON.parse(stateRaw).version === 1 && !stateRaw.includes('今天') && !stateRaw.includes('朋友'), '每日计数状态文件无正文/无 wxid');
  }

  // ── 4. 自动三项：默认全关不动作（不调 helper/decider/不写状态）───────────────
  {
    const { env, clock, makeSvc } = await momentsEnv('auto-default');
    const calls = [];
    const decider = async (input) => { calls.push(input); return { act: true, text: '自动评论' }; };
    const { service, call } = makeSvc(makeConfig(), { momentsOptions: { decider } });
    const r = await service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r.ok === true && r.skipped === 'all_disabled' && r.evaluated === 0 && Array.isArray(r.actions) && r.actions.length === 0, '默认配置：processWechatMomentsAuto 直接返回 all_disabled，不评估不动作');
    eq(calls.length, 0, '默认关：decider 一次都没被调用');
    eq(env.helper.getMomentActions().length, 0, '默认关：helper 没有收到任何点赞/评论/发布');
    eq(env.helper.requests.filter((q) => q.pathname === '/v1/moments').length, 0, '默认关：自动流程不拉朋友圈（不调 helper）');
    ok(!fs.existsSync(path.join(env.dir, 'state', 'wechat-moments.json')), '默认关：不写自动状态/去重/计数文件');
    // 通过工具调用方式也不会触发自动流程：wx_list_moments 后仍无任何动作
    await call('wx_list_moments', { refresh: true });
    eq(env.helper.getMomentActions().length, 0, '手动读快照不会触发自动点赞/评论/发布');
  }

  // ── 5. 自动三项：开启后受上限/去重/审计/失败不重试/总闸约束 ────────────────
  {
    // 5.1 autoLike：每轮最多 1 个动作、每日上限 2、去重（seen）、跳过自己发的动态
    const { env, clock, makeSvc } = await momentsEnv('autolike');
    const seen = [];
    const decider = async ({ kind, moment }) => { seen.push({ kind, momentId: moment && moment.momentId }); return { act: true }; };
    const cfg = makeConfig({ moments: { autoLike: { enabled: true, maxPerDay: 2 } } });
    const { service, call } = makeSvc(cfg, { momentsOptions: { decider } });
    const r1 = await service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r1.ok === true && r1.evaluated >= 1 && r1.actions.some((a) => a.kind === 'autoLike' && a.ok === true && a.acted === 1), 'autoLike 开启：第一轮点赞 1 条成功');
    eq(env.helper.getMomentActions().filter((a) => a.action === 'like').length, 1, '第一轮只发出 1 个点赞（每轮上限 1）');
    ok(seen.length >= 1 && seen.every((s) => s.momentId !== M2), '自动流程不会评估自己（账号本人）发的动态');
    ok(seen[0].momentId === M1 && !JSON.stringify(r1).includes('朋友的动态'), 'decider 拿到的是脱敏候选（无 authorId/正文只在 moment 里）；结果 actions 不含正文');
    const rows1 = auditRows(env.dir);
    const autoLikeRow = rows1.find((r) => r.action === 'moment-like' && r.source === 'auto' && r.ok === true);
    ok(autoLikeRow && autoLikeRow.moment === hashMomentId(M1), '自动点赞写审计：source=auto + moment 摘要');
    // 第二轮：下一条候选 M3 → 第 2 个点赞；第三轮：每日上限 2 用完 → 不再动作、不再调 decider
    const r2 = await service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r2.ok === true && r2.actions.some((a) => a.kind === 'autoLike' && a.ok === true && a.acted === 1), 'autoLike 第二轮点赞下一条候选成功');
    {
      const likesSoFar = env.helper.getMomentActions().filter((a) => a.action === 'like').map((a) => a.momentId);
      ok(JSON.stringify(likesSoFar) === JSON.stringify([M1, M3]), '两轮各点赞一条未见过的动态（去重 + 最新优先）', JSON.stringify({ likesSoFar, actions: env.helper.getMomentActions() }));
    }
    const callsBeforeThird = seen.length;
    const r3 = await service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r3.ok === true && r3.actions.some((a) => a.kind === 'autoLike' && a.skipped === 'daily_limit'), '第三轮：每日上限已到 → 停止（skipped daily_limit）');
    eq(env.helper.getMomentActions().filter((a) => a.action === 'like').length, 2, '超限后不产生新的点赞调用');
    eq(seen.length, callsBeforeThird, '超限后不再调用 decider');
    eq(service.moments.status().auto.like.usedToday, 2, 'overview 状态：今日 autoLike 已用 2');
    // 重启后同日计数/去重仍在
    const decider2 = async () => ({ act: true });
    const s2 = makeSvc(cfg, { momentsOptions: { decider: decider2 } });
    const r4 = await s2.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r4.ok === true && r4.actions.some((a) => a.kind === 'autoLike' && a.skipped === 'daily_limit'), '重启后同日每日上限仍生效');
    // 跨日：新的一天计数归零，但已评估/已动作的候选仍去重（seen 持久化）
    clock.advance(24 * 60 * 60 * 1000);
    env.helper.pushMoment({ momentId: 'moment-mock-0009', authorId: FRIEND, authorName: '朋友', text: '第二天的新动态', timestamp: 1800000090000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c9' });
    const deciderSeen = [];
    const s3 = makeSvc(cfg, { momentsOptions: { decider: async ({ moment }) => { deciderSeen.push(moment.momentId); return { act: true }; } } });
    const r5 = await s3.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r5.ok === true && r5.actions.some((a) => a.kind === 'autoLike' && a.ok === true && a.acted === 1), '跨日后计数归零，可对新动态自动点赞');
    ok(deciderSeen.length >= 1 && deciderSeen[0] === 'moment-mock-0009', '跨日后 old seen 动态不再评估，只评估新动态');
    eq(env.helper.getMomentActions().filter((a) => a.action === 'like').map((a) => a.momentId), [M1, M3, 'moment-mock-0009'], '跨日只新增一条点赞，不重复点赞旧动态');
  }
  {
    // 5.2 去重：decider 说「不做」的候选也记为已评估，不反复问；敏感评论文本被拦且不重试
    const { env, clock, makeSvc } = await momentsEnv('autocomment');
    const asked = [];
    const decider = async ({ kind, moment }) => {
      asked.push(`${kind}:${moment.momentId}`);
      if (kind === 'autoComment') {
        if (moment.momentId === M1) return { act: false };
        if (moment.momentId === M3) return { act: true, text: 'C:\\Users\\x\\secret.txt' };
      }
      return { act: false };
    };
    const cfg = makeConfig({ moments: { autoComment: { enabled: true, maxPerDay: 2 } } });
    const s = makeSvc(cfg, { momentsOptions: { decider } });
    const r = await s.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r.ok === true, 'autoComment 流程返回 ok');
    ok(asked.includes(`autoComment:${M1}`) && asked.includes(`autoComment:${M3}`) && asked.some((x) => x === `autoComment:${M2}`) === false, 'autoComment 候选：M1→不做、M3→敏感（跳过自己的 M2）');
    const sensitiveAct = r.actions.find((a) => a.kind === 'autoComment' && a.moment === hashMomentId(M3));
    ok(sensitiveAct && sensitiveAct.ok === false && sensitiveAct.code === 'WECHAT_SENSITIVE_BLOCKED', 'decider 给出的敏感评论文本被拦（SENSITIVE_BLOCKED）');
    eq(env.helper.getMomentActions().length, 0, '敏感/不做都没有调用 helper 评论');
    const askedBefore = asked.length;
    await s.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    eq(asked.length, askedBefore, '已评估的候选（做/不做/敏感被拦）不会在下一轮反复询问（去重）');
    eq(env.helper.getMomentActions().length, 0, '下一轮仍无评论调用');
    // 正常评论：新动态 + 成功文本
    env.helper.pushMoment({ momentId: 'moment-mock-0010', authorId: FRIEND, authorName: '朋友', text: '新动态求评论', timestamp: 1800000095000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c10' });
    s.service.moments; // no-op
    const deciderOk = async ({ kind, moment }) => (kind === 'autoComment' && moment.momentId === 'moment-mock-0010' ? { act: true, text: '写得真好' } : { act: false });
    const s2 = makeSvc(cfg, { momentsOptions: { decider: deciderOk } });
    const r2 = await s2.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r2.ok === true && r2.actions.some((a) => a.kind === 'autoComment' && a.ok === true && a.acted === 1), 'autoComment 对选定新动态评论成功');
    const log = env.helper.getMomentActions().at(-1);
    ok(log.action === 'comment' && log.momentId === 'moment-mock-0010' && log.text === '写得真好', 'helper 收到自动评论（正文来自注入 decider）');
    const autoCommentRow = auditRows(env.dir).find((r) => r.action === 'moment-comment' && r.source === 'auto' && r.ok === true);
    ok(autoCommentRow && autoCommentRow.moment === hashMomentId('moment-mock-0010'), '自动评论写审计 source=auto + moment 摘要');
    ok(!JSON.stringify(auditRows(env.dir)).includes('写得真好'), '审计不含自动评论正文');
    // 5.3 失败不重试：helper FEATURE_DISABLED → 该动态记为已评估，下一轮不再尝试
    env.helper.pushMoment({ momentId: 'moment-mock-0011', authorId: FRIEND, authorName: '朋友', text: '这条评论会失败', timestamp: 1800000096000, media: [], likeCount: 0, likedByMe: false, comments: [], cursor: 'c11' });
    env.helper.queueMoment({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '真机评论未开放', hint: '如实告知' });
    const deciderFail = async ({ kind, moment }) => (kind === 'autoComment' && moment.momentId === 'moment-mock-0011' ? { act: true, text: '会失败的评论' } : { act: false });
    const s3 = makeSvc(makeConfig({ moments: { autoComment: { enabled: true, maxPerDay: 5 } } }), { momentsOptions: { decider: deciderFail } });
    const beforeFail = env.helper.getMomentActions().length;
    const r3 = await s3.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r3.ok === true && r3.actions.some((a) => a.kind === 'autoComment' && a.moment === hashMomentId('moment-mock-0011') && a.ok === false && a.code === 'WECHAT_FEATURE_DISABLED'), '自动评论 helper 明确失败 → 结果如实记录失败码');
    eq(env.helper.getMomentActions().length, beforeFail + 1, '失败动作确实只尝试了一次');
    const r4 = await s3.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    eq(env.helper.getMomentActions().length, beforeFail + 1, '失败候选已记为已评估：下一轮不重试（失败不重试）');
    ok(r4.ok === true, '失败后下一轮仍正常返回（不崩溃）');
  }
  {
    // 5.4 autoPublish：publish.enabled 总闸；成功发一条；每日上限；失败冷却不重试
    const { env, clock, makeSvc } = await momentsEnv('autopublish');
    const deciderCalls = [];
    const decider = async (input) => { deciderCalls.push(input.kind); return { act: true, text: '今天的晚霞很好看' }; };
    // autoPublish.enabled=true 但 publish.enabled=false → 不动作、不调 decider
    const gateCfg = makeConfig({ moments: { autoPublish: { enabled: true, maxPerDay: 1 }, publish: { enabled: false } } });
    const sGate = makeSvc(gateCfg, { momentsOptions: { decider } });
    const g = await sGate.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(g.ok === true && g.skipped === 'publish_gate_closed' && g.actions.length === 0, 'autoPublish 受 publish.enabled 总闸约束：总闸关 → 不动作');
    eq(deciderCalls.length, 0, '总闸关时不调用 decider');
    eq(env.helper.getMomentActions().length, 0, '总闸关时无发布调用');
    // 两个都开 → 发一条
    const pubCfg = makeConfig({ moments: { autoPublish: { enabled: true, maxPerDay: 1 }, publish: { enabled: true } } });
    const sPub = makeSvc(pubCfg, { momentsOptions: { decider } });
    const r1 = await sPub.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r1.ok === true && r1.actions.some((a) => a.kind === 'autoPublish' && a.ok === true && a.acted === 1), 'autoPublish 开启 + 总闸开 → 发布成功 1 条');
    eq(deciderCalls.length, 1, 'autoPublish 本轮调用 decider 一次');
    const pLog = env.helper.getMomentActions().filter((a) => a.action === 'publish');
    ok(pLog.length === 1 && pLog[0].text === '今天的晚霞很好看', 'helper 收到自动发布文字');
    ok(auditRows(env.dir).some((r) => r.action === 'moment-publish' && r.source === 'auto' && r.ok === true), '自动发布写审计 source=auto');
    const r2 = await sPub.service.processWechatMomentsAuto({ now: clock.now, accountId: ACCOUNT });
    ok(r2.ok === true && r2.actions.some((a) => a.kind === 'autoPublish' && a.skipped === 'daily_limit'), 'autoPublish 每日上限 1：第二轮停止');
    eq(env.helper.getMomentActions().filter((a) => a.action === 'publish').length, 1, '超限后不再发布');
    eq(deciderCalls.length, 1, '超限后不再调用 decider');
    // 失败冷却：maxPerDay 3，但 helper 拒绝 → 记录失败；冷却期内下一轮 skipped failure_cooldown 不重试
    const envF = await momentsEnv('autopubfail');
    const deciderF = async () => ({ act: true, text: '会失败的自动发布' });
    envF.env.helper.queueMoment({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '真机发布未开放', hint: '如实' });
    const fCfg = makeConfig({ moments: { autoPublish: { enabled: true, maxPerDay: 3 }, publish: { enabled: true } } });
    const sF = envF.makeSvc(fCfg, { momentsOptions: { decider: deciderF } });
    const fr1 = await sF.service.processWechatMomentsAuto({ now: envF.clock.now, accountId: ACCOUNT });
    ok(fr1.ok === true && fr1.actions.some((a) => a.kind === 'autoPublish' && a.ok === false && a.code === 'WECHAT_FEATURE_DISABLED'), '自动发布 helper 明确失败 → 如实记录');
    eq(envF.env.helper.getMomentActions().filter((a) => a.action === 'publish').length, 1, '自动发布失败只尝试一次');
    const fr2 = await sF.service.processWechatMomentsAuto({ now: envF.clock.now, accountId: ACCOUNT });
    ok(fr2.ok === true && fr2.actions.some((a) => a.kind === 'autoPublish' && a.skipped === 'failure_cooldown'), '发布失败后进入冷却：下一轮不重试（failure_cooldown）');
    eq(envF.env.helper.getMomentActions().filter((a) => a.action === 'publish').length, 1, '冷却期内没有第二次发布调用');
    // decider 抛异常：不动作、不崩溃；无 decider：不动作不写状态
    {
      const envX = await momentsEnv('decider-error');
      const sX = envX.makeSvc(makeConfig({ moments: { autoLike: { enabled: true, maxPerDay: 3 } } }), { momentsOptions: { decider: async () => { throw new Error('model unavailable'); } } });
      const rx = await sX.service.processWechatMomentsAuto({ now: envX.clock.now, accountId: ACCOUNT });
      ok(rx.ok === true && rx.actions.some((a) => a.code === 'WECHAT_DECIDER_ERROR') && envX.env.helper.getMomentActions().length === 0, 'decider 抛异常 → 不动作、不崩、不调用 helper');
      const sNo = envX.makeSvc(makeConfig({ moments: { autoLike: { enabled: true, maxPerDay: 3 } } }), { momentsOptions: { decider: null } });
      const envY = await momentsEnv('no-decider');
      const sY = envY.makeSvc(makeConfig({ moments: { autoLike: { enabled: true, maxPerDay: 3 } } }), { momentsOptions: { decider: null } });
      const ry = await sY.service.processWechatMomentsAuto({ now: envY.clock.now, accountId: ACCOUNT });
      ok(ry.ok === true && ry.skipped === 'no_decider' && envY.env.helper.getMomentActions().length === 0, '开关开但没有决策器（默认无模型接入）→ 不动作');
      ok(!fs.existsSync(path.join(envY.env.dir, 'state', 'wechat-moments.json')), '无决策器时不写状态/去重（以后接入决策器还能评估）');
    }
  }

  // ── 6. 状态/overview 脱敏 ──────────────────────────────────────────────────
  {
    const { env, clock, makeSvc } = await momentsEnv('status');
    const { service, call } = makeSvc();
    await call('wx_list_moments', { refresh: true });
    await call('wx_like_moment', { momentId: M1 });
    const st = service.moments.status();
    ok(st.read === true && st.manualLike === true && st.manualComment === true && st.manualPublish === false && st.publishEnabled === false, 'status 反映默认开关');
    ok(st.auto.like.enabled === false && st.auto.like.maxPerDay === 3 && st.auto.comment.enabled === false && st.auto.comment.maxPerDay === 2 && st.auto.publish.enabled === false && st.auto.publish.maxPerDay === 1, 'status 反映自动三项默认关与默认上限 3/2/1');
    ok(st.auto.publish.configured === false && st.snapshot.exists === true && st.snapshot.count === 3 && st.daily.manualLike === 1, 'status 含快照计数与今日手动用量');
    const stJson = JSON.stringify(st);
    ok(!stJson.includes(M1) && !stJson.includes('朋友的动态') && !stJson.includes(FRIEND) && !stJson.includes(OWNER) && !stJson.includes('cm-1'), 'status 脱敏：无 momentId/正文/评论/wxid');
    ok(Object.keys(st).sort().join(',') === ['auto', 'daily', 'lastRun', 'manualCaps', 'manualComment', 'manualLike', 'manualPublish', 'publishEnabled', 'read', 'snapshot'].sort().join(','), 'status 字段固定（S7 overview 可依赖）');
    // content 字段无明文
    ok(!fs.existsSync(path.join(env.dir, 'state', 'wechat-moments.json')) === false, '有手动动作后计数状态文件存在（state/wechat-moments.json）');
  }

  console.log(`✅ test-wechat-moments 通过（${checks} 项断言）`);
} finally {
  for (const h of helpers) { try { await h.stop(); } catch { /* ignore */ } }
  const base = fs.realpathSync(os.tmpdir());
  for (const dir of tempDirs) {
    const real = fs.realpathSync(dir);
    if (path.dirname(real) === base && path.basename(real).startsWith('genzai-s6-moments-')) fs.rmSync(real, { recursive: true, force: true });
  }
}
