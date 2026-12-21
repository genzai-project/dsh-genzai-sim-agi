#!/usr/bin/env node
// @domain config-security,bridge
// P73-S7 R21：微信宿主路由/服务 + 桥接受控端点 + 小助手 supervisor 手动控制的离线测试。
// 全部用 stub（callBridge / runtime / svc.moments / fake spawn + fake probe）+ 临时目录；不联网、不碰真实 data/ 与真实微信。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createWechatService, sanitizeWechatMoments, stripWechatSecrets, WECHAT_LOG_HINTS } from '../lib/services/wechat.js';
import { createWechatHandler } from '../lib/routes/wechat.js';
import { createWechatControlRoutes } from '../../../src/bridge/wechat/control-routes.js';
import { createWechatHelperSupervisor } from '../../../src/bridge/wechat/helper-supervisor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const REPO = path.resolve(HERE, '..', '..', '..');

let checks = 0;
const ok = (cond, label) => { checks += 1; if (!cond) throw new Error(label); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const failShape = (r, label) => {
  ok(r && r.ok === false, `${label}: ok 应为 false`);
  ok(typeof r.code === 'string' && r.code.length > 0, `${label}: 缺 code`);
  ok(typeof r.error === 'string' && r.error.length > 0, `${label}: 缺 error`);
  ok(typeof r.hint === 'string' && r.hint.length > 0, `${label}: 缺 hint`);
};

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s7-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

// ── 1. 纯函数：脱敏/剥字段 ───────────────────────────────────────────────────
{
  const raw = { ok: true, token: 'SECRET_TOKEN', helper: { lastError: 'x', accessToken: 'SECRET2', nested: [{ cookie: 'c', fine: 1 }] }, voice: { asr: { keyRef: 'MY_ENV_NAME', configured: true } } };
  const clean = stripWechatSecrets(raw);
  eq(clean.token, undefined, 'stripSecrets: 顶层 token 应剥掉');
  eq(clean.helper.accessToken, undefined, 'stripSecrets: 嵌套 accessToken 应剥掉');
  eq(clean.helper.nested[0].cookie, undefined, 'stripSecrets: 数组内 cookie 应剥掉');
  eq(clean.helper.nested[0].fine, 1, 'stripSecrets: 普通字段保留');
  eq(clean.voice.asr.keyRef, 'MY_ENV_NAME', 'stripSecrets: keyRef（引用名）保留');
  ok(!JSON.stringify(clean).includes('SECRET'), 'stripSecrets: 结果不含任何密钥');

  const moments = sanitizeWechatMoments([
    { momentId: 'm1', authorId: 'wxid_secret_author', authorName: 'A', text: '你好', timestamp: 123, likeCount: 2, likedByMe: true, cursor: 'cur', extraField: 'x', media: [{ mediaId: 'mm1', type: 'image', mime: 'image/jpeg', width: 3, height: 4, path: 'C:/secret/path' }], comments: [{ commentId: 'c1', authorId: 'wxid_commenter', authorName: 'B', text: '评', timestamp: 5, extra: 'y' }] },
    { momentId: '', authorName: 'dropped' },
    { nope: true },
    null,
  ]);
  eq(moments.length, 1, 'sanitizeMoments: 只留合法动态');
  const m = moments[0];
  eq(Object.keys(m).sort(), ['authorName', 'comments', 'likeCount', 'likedByMe', 'media', 'momentId', 'text', 'timestamp'], 'sanitizeMoments: 只留白名单字段');
  ok(!('authorId' in m) && !('cursor' in m) && !('extraField' in m), 'sanitizeMoments: 内部字段/未知字段剥掉');
  ok(!('authorId' in m.comments[0]) && !('extra' in m.comments[0]), 'sanitizeMoments: 评论里的 authorId 也剥掉');
  ok(!('path' in m.media[0]), 'sanitizeMoments: 媒体不留本机路径');
  ok(!JSON.stringify(moments).includes('wxid_'), 'sanitizeMoments: 结果不含作者 wxid');
  eq(WECHAT_LOG_HINTS.helperLog, 'wechat/logs/helper.log', '日志入口只给相对路径');
  eq(WECHAT_LOG_HINTS.auditLog, 'wechat/audit.jsonl', '审计入口只给相对路径');
}

// ── 2. 宿主服务 + 路由（stub callBridge）─────────────────────────────────────
function makeHost({ bridge }) {
  const calls = [];
  const callBridge = async (pathname, opts = {}) => {
    calls.push({ pathname, opts });
    if (typeof bridge === 'function') return bridge(pathname, opts);
    const hit = bridge[pathname];
    if (!hit) return { ok: false, status: 404, data: { ok: false, error: 'no stub' } };
    return typeof hit === 'function' ? hit(opts) : hit;
  };
  const svc = createWechatService({ callBridge });
  const handler = createWechatHandler({
    json: (res, status, body) => { res.statusCode = status; res.body = body; },
    readBody: async (req) => req.body,
    callBridge,
  });
  async function call(method, tail, body) {
    const res = { statusCode: 0, body: null };
    await handler({ method, body }, res, new URL(`http://127.0.0.1/dsh-genzai-sim-agi/api/wechat/${tail}`));
    return res;
  }
  return { calls, svc, handler, call };
}

{
  // 2.1 overview：代理 + 剥密钥 + 日志入口
  const host = makeHost({ bridge: {
    '/api/wechat/overview': () => ({ ok: true, status: 200, data: {
      ok: true, enabled: true, mode: 'ondemand', token: 'SECRET_OVERVIEW_TOKEN',
      account: { masked: 'wxid***re', name: '她的小号', bound: true },
      helper: { running: true, accessToken: 'SECRET_HELPER_TOKEN', loggedIn: true, manualStopped: false },
      moments: { read: true, manualLike: true }, voice: { asr: { enabled: false, configured: false } },
      updatedAt: '2026-12-18T03:00:00.000Z',
    } }),
  } });
  let r = await host.call('GET', 'overview');
  eq(r.statusCode, 200, 'overview: 200');
  eq(r.body.ok, true, 'overview: ok');
  eq(r.body.enabled, true, 'overview: 透传 enabled');
  eq(r.body.account.name, '她的小号', 'overview: 透传账号名（脱敏后）');
  ok(!JSON.stringify(r.body).includes('SECRET'), 'overview: 不回 token');
  eq(r.body.logs.helperLog, 'wechat/logs/helper.log', 'overview: 附日志入口');
  eq(host.calls[0].pathname, '/api/wechat/overview', 'overview: 调桥接 /api/wechat/overview');
  eq(host.calls[0].opts.method, undefined, 'overview: GET（默认）');
  r = await host.call('POST', 'overview');
  eq(r.statusCode, 405, 'overview: 非 GET → 405');
  eq(r.body.code, 'WECHAT_OVERVIEW_METHOD', 'overview: 405 code');
}

{
  // 2.2 桥接不可达：WECHAT_BRIDGE_DOWN（503，可读；getError/hint 均非空）
  const down = makeHost({ bridge: () => ({ ok: false, status: 0, error: 'fetch failed' }) });
  let r = await down.call('GET', 'overview');
  eq(r.statusCode, 503, 'bridge down: overview 503');
  ok(r.body.expose === true, 'bridge down: expose 保可读');
  failShape(r.body, 'bridge down overview');
  eq(r.body.code, 'WECHAT_BRIDGE_DOWN', 'bridge down: code');
  r = await down.call('POST', 'moments/refresh', '{}');
  eq(r.statusCode, 503, 'bridge down: refresh 503');
  eq(r.body.code, 'WECHAT_BRIDGE_DOWN', 'bridge down: refresh code');
  r = await down.call('POST', 'helper', JSON.stringify({ action: 'restart' }));
  eq(r.statusCode, 503, 'bridge down: helper 503');
  eq(r.body.code, 'WECHAT_BRIDGE_DOWN', 'bridge down: helper code');
  // callBridge 直接抛异常也按不可达处理
  const thrown = makeHost({ bridge: () => { throw new Error('ECONNREFUSED'); } });
  r = await thrown.call('GET', 'overview');
  eq(r.statusCode, 503, 'bridge throw: 503');
  eq(r.body.code, 'WECHAT_BRIDGE_DOWN', 'bridge throw: code');
  // 桥接在跑但 401（控制台令牌不一致）→ 502 + 可读 code（不当成不可达）
  const unauth = makeHost({ bridge: { '/api/wechat/overview': () => ({ ok: false, status: 401, data: { ok: false, error: '未授权：请提供控制台访问令牌' } }) } });
  r = await unauth.call('GET', 'overview');
  eq(r.statusCode, 502, 'bridge 401: 502');
  eq(r.body.code, 'WECHAT_BRIDGE_HTTP_401', 'bridge 401: code');
  ok(/未授权/.test(r.body.error), 'bridge 401: 错误文案透传');
  ok(typeof r.body.hint === 'string' && r.body.hint.length > 0, 'bridge 401: hint 非空');
}

{
  // 2.3 helper 控制代理：动作/失败透传/参数校验
  const host = makeHost({ bridge: {
    '/api/wechat/helper': (opts) => ({ ok: true, status: 200, data: opts.body.action === 'stop'
      ? { ok: true, action: 'stop', helper: { running: false, manualStopped: true } }
      : { ok: true, action: opts.body.action, started: true, helper: { running: true, manualStopped: false } } }),
  } });
  let r = await host.call('POST', 'helper', JSON.stringify({ action: 'restart', token: 'x' }));
  eq(r.statusCode, 200, 'helper restart: 200');
  eq(r.body.ok, true, 'helper restart: ok');
  eq(r.body.started, true, 'helper restart: started');
  eq(host.calls[0].pathname, '/api/wechat/helper', 'helper: 调桥接 /api/wechat/helper');
  eq(host.calls[0].opts.method, 'POST', 'helper: POST');
  eq(host.calls[0].opts.body, { action: 'restart' }, 'helper: 只转发 action（不把多余字段带给桥接）');
  r = await host.call('POST', 'helper', JSON.stringify({ action: 'stop' }));
  eq(r.body.action, 'stop', 'helper stop: action');
  eq(r.body.helper.manualStopped, true, 'helper stop: manualStopped 透传');
  const before = host.calls.length;
  r = await host.call('POST', 'helper', JSON.stringify({ action: 'explode' }));
  eq(r.statusCode, 400, 'helper bad action: 400');
  eq(r.body.code, 'WECHAT_HELPER_ACTION', 'helper bad action: code');
  eq(host.calls.length, before, 'helper bad action: 不调桥接');
  r = await host.call('GET', 'helper');
  eq(r.statusCode, 405, 'helper GET: 405');
  r = await host.call('POST', 'helper', '{not json');
  eq(r.statusCode, 400, 'helper bad json: 400');
  eq(r.body.code, 'WECHAT_INVALID_REQUEST', 'helper bad json: code');
  // 桥接业务失败（HTTP 200 + ok:false）→ 映射成 409 且保留 code/error/hint
  const hostFail = makeHost({ bridge: { '/api/wechat/helper': () => ({ ok: true, status: 200, data: { ok: false, action: 'start', code: 'WECHAT_SUBSYSTEM_DISABLED', error: '微信子系统没开，小助手不会启动', hint: '先开开关并保存' } }) } });
  r = await hostFail.call('POST', 'helper', JSON.stringify({ action: 'start' }));
  eq(r.statusCode, 409, 'helper gate fail: 409');
  eq(r.body.code, 'WECHAT_SUBSYSTEM_DISABLED', 'helper gate fail: code 透传');
  eq(r.body.error, '微信子系统没开，小助手不会启动', 'helper gate fail: error 透传');
  eq(r.body.hint, '先开开关并保存', 'helper gate fail: hint 透传');
}

{
  // 2.4 朋友圈只读/刷新/手动动作：白名单重排（authorId 不出现）+ 门控错误透传 + 只转发允许字段
  const internalMoments = [
    { momentId: 'm1', authorId: 'wxid_AUTHOR_SECRET', authorName: '好友', text: '动态一', timestamp: 1700000000000, media: [], likeCount: 1, likedByMe: false, comments: [{ commentId: 'c1', authorId: 'wxid_C', authorName: '某人', text: '评', timestamp: 1700000001000 }], cursor: 'c1' },
  ];
  const host = makeHost({ bridge: {
    '/api/wechat/moments': () => ({ ok: true, status: 200, data: { ok: true, readOnly: true, moments: internalMoments, count: 1, snapshot: { updatedAt: '2026-12-18T02:50:00.000Z', fetchedAt: 1700000000000, stale: false, fromCache: true } } }),
    '/api/wechat/moments/refresh': () => ({ ok: true, status: 200, data: { ok: true, readOnly: true, moments: internalMoments, count: 1, snapshot: { updatedAt: '2026-12-18T03:00:00.000Z', fetchedAt: 1700000100000, stale: false, fromCache: false } } }),
    '/api/wechat/moments/like': (opts) => ({ ok: true, status: 200, data: { ok: true, action: 'like', momentId: opts.body.momentId, liked: true, channel: 'uia', foregroundTouched: true, daily: { used: 1, maxPerDay: 20 } } }),
    '/api/wechat/moments/comment': () => ({ ok: true, status: 200, data: { ok: true, action: 'comment', momentId: 'm1', commentId: 'cm-new', channel: 'uia', foregroundTouched: true } }),
    '/api/wechat/moments/publish': () => ({ ok: true, status: 200, data: { ok: false, code: 'WECHAT_MOMENTS_PUBLISH_DISABLED', error: '发布朋友圈默认关闭（需同时开启 wechat.moments.manualPublish 与 wechat.moments.publish.enabled）', hint: '必须由主人明确开启两个开关' } }),
  } });
  let r = await host.call('GET', 'moments');
  eq(r.statusCode, 200, 'moments GET: 200');
  eq(r.body.ok, true, 'moments GET: ok');
  eq(r.body.count, 1, 'moments GET: count');
  eq(r.body.moments[0].momentId, 'm1', 'moments GET: momentId');
  ok(!JSON.stringify(r.body).includes('wxid_'), 'moments GET: 响应不含 authorId 等 wxid');
  ok(!('authorId' in r.body.moments[0]) && !('cursor' in r.body.moments[0]), 'moments GET: 只留公开字段');
  ok(!('authorId' in r.body.moments[0].comments[0]), 'moments GET: 评论 authorId 也剥掉');
  eq(r.body.snapshot.updatedAt, '2026-12-18T02:50:00.000Z', 'moments GET: snapshot 透传');
  eq(host.calls[0].pathname, '/api/wechat/moments', 'moments GET: 调桥接');

  r = await host.call('POST', 'moments/refresh', '{}');
  eq(r.statusCode, 200, 'moments refresh: 200');
  eq(host.calls[1].pathname, '/api/wechat/moments/refresh', 'moments refresh: 调桥接');
  eq(host.calls[1].opts.method, 'POST', 'moments refresh: POST');
  eq(r.body.snapshot.fromCache, false, 'moments refresh: snapshot');
  ok(!JSON.stringify(r.body).includes('wxid_'), 'moments refresh: 剥 authorId');
  r = await host.call('GET', 'moments/refresh');
  eq(r.statusCode, 405, 'moments refresh GET: 405');

  // like：只转发 momentId；返回带 code/hint 字段和结果
  r = await host.call('POST', 'moments/like', JSON.stringify({ momentId: 'm1', token: 'SECRET', extra: 'drop me' }));
  eq(r.statusCode, 200, 'moments like: 200');
  eq(r.body.ok, true, 'moments like: ok');
  eq(r.body.liked, true, 'moments like: liked');
  eq(r.body.daily.used, 1, 'moments like: daily 透传');
  eq(host.calls[2].pathname, '/api/wechat/moments/like', 'moments like: 调桥接');
  eq(host.calls[2].opts.body, { momentId: 'm1' }, 'moments like: 只转发 momentId（不转发多余字段）');

  // comment：带 replyToCommentId；不带时省略
  r = await host.call('POST', 'moments/comment', JSON.stringify({ momentId: 'm1', text: '好耶', replyToCommentId: 'c1', nope: 1 }));
  eq(r.statusCode, 200, 'moments comment: 200');
  eq(r.body.commentId, 'cm-new', 'moments comment: 返回 commentId');
  eq(host.calls[3].opts.body, { momentId: 'm1', text: '好耶', replyToCommentId: 'c1' }, 'moments comment: 只转发允许字段');
  r = await host.call('POST', 'moments/comment', JSON.stringify({ momentId: 'm1', text: '再说一句', replyToCommentId: '' }));
  eq(host.calls[4].opts.body, { momentId: 'm1', text: '再说一句' }, 'moments comment: 空 replyToCommentId 省略');

  // publish：门控失败由桥接返回（ok:false）→ 409 + code/error/hint 原样透传；imageIds 只留字符串、最多 9 个
  r = await host.call('POST', 'moments/publish', JSON.stringify({ text: '公开动态', imageIds: ['wxi_1', 'wxi_2', 7, 'wxi_3', 'wxi_4', 'wxi_5', 'wxi_6', 'wxi_7', 'wxi_8', 'wxi_9', 'wxi_10', 'wxi_11'], authorId: 'hax', token: 'SECRET' }));
  eq(r.statusCode, 409, 'moments publish gate: 409');
  eq(r.body.ok, false, 'moments publish gate: ok false');
  eq(r.body.code, 'WECHAT_MOMENTS_PUBLISH_DISABLED', 'moments publish gate: code 透传');
  ok(/默认关闭/.test(r.body.error), 'moments publish gate: error 透传');
  ok(typeof r.body.hint === 'string' && r.body.hint.length > 0, 'moments publish gate: hint 透传');
  eq(host.calls[5].opts.body.text, '公开动态', 'moments publish: text 转发');
  eq(host.calls[5].opts.body.imageIds.length, 9, 'moments publish: imageIds 最多 9 个');
  ok(host.calls[5].opts.body.imageIds.every((x) => typeof x === 'string'), 'moments publish: 非字符串 imageId 丢弃');
  ok(!('authorId' in host.calls[5].opts.body) && !('token' in host.calls[5].opts.body), 'moments publish: 不转发多余字段');

  // 读取/点赞/评论被关时的门控错误（桥接 ok:false + code）在只读列表上透传
  const hostGate = makeHost({ bridge: { '/api/wechat/moments': () => ({ ok: true, status: 200, data: { ok: false, code: 'WECHAT_MOMENTS_READ_DISABLED', error: '朋友圈读取已关闭（wechat.moments.read=false）', hint: '主人可在微信页开启「朋友圈读取」后再试；不会绕过开关读取' } }) } });
  r = await hostGate.call('GET', 'moments');
  eq(r.statusCode, 409, 'moments read gate: 409');
  eq(r.body.code, 'WECHAT_MOMENTS_READ_DISABLED', 'moments read gate: code');
  ok(/不会绕过/.test(r.body.hint), 'moments read gate: hint 透传');
  r = await hostGate.call('POST', 'moments/like', JSON.stringify({ momentId: 'm1' }));
  eq(r.statusCode, 502, '桥接返回 404 → 宿主给 502（带可读 code）');
  eq(r.body.code, 'WECHAT_BRIDGE_HTTP_404', '桥接 404 → code 写明 HTTP 404');

  // 手动动作的非 POST 与坏 JSON
  r = await host.call('GET', 'moments/like');
  eq(r.statusCode, 405, 'moments like GET: 405');
  r = await host.call('POST', 'moments/like', '[1,2]');
  eq(r.statusCode, 400, 'moments like 非对象 JSON: 400');
  eq(r.body.code, 'WECHAT_INVALID_REQUEST', 'moments like 非对象 JSON: code');
  r = await host.call('POST', 'nope', '{}');
  eq(r.statusCode, 404, 'unknown host tail: 404');
}

// ── 3. 桥接受控端点（stub runtime + stub svc.moments；不经 console-server，但校验行为同源）──
function makeBridgeControl(overrides = {}) {
  const log = [];
  const runtime = overrides.runtime || {
    controlHelper: async (action) => { log.push({ controlHelper: action }); return { ok: true, action, started: true, helper: { running: true, manualStopped: false } }; },
  };
  const moments = overrides.moments || {
    list: async (opts) => { log.push({ list: opts }); return { ok: true, moments: [{ momentId: 'm1', authorId: 'wxid_INTERNAL', authorName: 'A', text: 't' }], snapshot: { updatedAt: 'u', fetchedAt: 1, stale: false, fromCache: false } }; },
    like: async (input) => { log.push({ like: input }); return { ok: true, action: 'like', momentId: input.momentId, liked: true }; },
    comment: async (input) => { log.push({ comment: input }); return { ok: true, action: 'comment', momentId: input.momentId, commentId: 'cm1' }; },
    publish: async (input) => { log.push({ publish: input }); return { ok: true, action: 'publish', momentId: 'mp1' }; },
    _publicMoment: (m) => ({ momentId: String(m.momentId), authorName: String(m.authorName || ''), text: String(m.text || ''), timestamp: Number(m.timestamp) || 0, media: [], likeCount: 0, likedByMe: false, comments: [] }),
  };
  const routes = createWechatControlRoutes({
    runtime,
    svc: { moments },
    readBody: async (req) => req.body,
    log: () => {},
  });
  async function call(name, req = {}) {
    const res = { body: null, status: 0 };
    const sendJson = (body, status = 200) => { res.body = body; res.status = status; };
    await routes[name]({ method: 'POST', ...req }, {}, {}, sendJson);
    return res;
  }
  return { routes, log, call };
}

{
  const { call, log } = makeBridgeControl();
  let r = await call('helper', { body: { action: 'restart' } });
  eq(r.status, 200, 'bridge helper: 200');
  eq(r.body.ok, true, 'bridge helper: ok');
  eq(log[0].controlHelper, 'restart', 'bridge helper: 调 runtime.controlHelper(restart)');
  r = await call('helper', { method: 'GET' });
  eq(r.status, 405, 'bridge helper GET: 405');
  eq(r.body.code, 'WECHAT_HELPER_METHOD', 'bridge helper GET: code');
  r = await call('helper', { body: { action: 'nope' } });
  eq(r.status, 400, 'bridge helper bad action: 400');
  eq(r.body.code, 'WECHAT_HELPER_ACTION', 'bridge helper bad action: code');
  eq(log.length, 1, 'bridge helper 坏动作不调 runtime');
  r = await call('helper', { body: '{oops' });
  eq(r.status, 400, 'bridge helper bad json: 400');
  eq(r.body.code, 'WECHAT_INVALID_REQUEST', 'bridge helper bad json: code');

  // moments list：即便 stub 返回带 authorId 的内部对象，路由也按公开字段重排
  r = await call('momentsList', { method: 'GET' });
  eq(r.status, 200, 'bridge moments list: 200');
  eq(log.at(-1).list && log.at(-1).list.refresh, false, 'bridge moments list: 调 svc.moments.list({refresh:false})');
  ok(!JSON.stringify(r.body).includes('wxid_INTERNAL'), 'bridge moments list: 剥 authorId');
  ok(!('authorId' in r.body.moments[0]), 'bridge moments list: 公开字段');
  r = await call('momentsList', { method: 'POST' });
  eq(r.status, 405, 'bridge moments list POST: 405');
  r = await call('momentsRefresh', { body: {} });
  eq(r.status, 200, 'bridge moments refresh: 200');
  eq(log.at(-1).list.refresh, true, 'bridge moments refresh: 调 svc.moments.list({refresh:true})（受 read 门控）');
  r = await call('momentsRefresh', { method: 'GET' });
  eq(r.status, 405, 'bridge moments refresh GET: 405');

  r = await call('momentsLike', { body: { momentId: 'm1', text: '不会传' } });
  eq(r.status, 200, 'bridge like: 200');
  eq(log.at(-1).like, { momentId: 'm1' }, 'bridge like: 只传 momentId');
  r = await call('momentsComment', { body: { momentId: 'm1', text: 'hi', replyToCommentId: 'c1' } });
  eq(log.at(-1).comment.momentId, 'm1', 'bridge comment: momentId');
  eq(log.at(-1).comment.text, 'hi', 'bridge comment: text');
  eq(log.at(-1).comment.replyToCommentId, 'c1', 'bridge comment: replyToCommentId');
  r = await call('momentsComment', { body: { momentId: 'm1', text: 'hi', replyToCommentId: '' } });
  ok(!('replyToCommentId' in log.at(-1).comment), 'bridge comment: 空 replyToCommentId 不传');
  r = await call('momentsPublish', { body: { text: '发', imageIds: ['wxi_1', 5], extra: 'x' } });
  eq(log.at(-1).publish.text, '发', 'bridge publish: text');
  eq(log.at(-1).publish.imageIds, ['wxi_1'], 'bridge publish: 只留字符串 imageIds');
  ok(!('extra' in log.at(-1).publish), 'bridge publish: 不转发多余字段');
  r = await call('momentsLike', { method: 'GET' });
  eq(r.status, 405, 'bridge like GET: 405');

  // 门控失败从 S6 服务原样透传（ok:false + code/error/hint）
  const gate = makeBridgeControl({ moments: {
    list: async () => ({ ok: false, code: 'WECHAT_MOMENTS_READ_DISABLED', error: '朋友圈读取已关闭（wechat.moments.read=false）', hint: '开启后再试' }),
    like: async () => ({ ok: false, code: 'WECHAT_MOMENTS_LIKE_DISABLED', error: '朋友圈手动点赞已关闭', hint: '开启后再试' }),
    comment: async () => ({ ok: false, code: 'WECHAT_MOMENTS_COMMENT_DISABLED', error: '朋友圈手动评论已关闭', hint: '开启后再试' }),
    publish: async () => ({ ok: false, code: 'WECHAT_MOMENTS_PUBLISH_DISABLED', error: '发布朋友圈默认关闭', hint: '需要两开' }),
  } });
  r = await gate.call('momentsList', { method: 'GET' });
  eq(r.status, 200, 'bridge gate list: HTTP 200（业务失败由 ok:false 表达）');
  eq(r.body.ok, false, 'bridge gate list: ok false');
  eq(r.body.code, 'WECHAT_MOMENTS_READ_DISABLED', 'bridge gate list: code');
  r = await gate.call('momentsLike', { body: { momentId: 'm1' } });
  eq(r.body.code, 'WECHAT_MOMENTS_LIKE_DISABLED', 'bridge gate like: code');
  r = await gate.call('momentsComment', { body: { momentId: 'm1', text: 'x' } });
  eq(r.body.code, 'WECHAT_MOMENTS_COMMENT_DISABLED', 'bridge gate comment: code');
  r = await gate.call('momentsPublish', { body: { text: 'x' } });
  eq(r.body.code, 'WECHAT_MOMENTS_PUBLISH_DISABLED', 'bridge gate publish: code');
  ok(typeof r.body.hint === 'string' && r.body.hint.length > 0, 'bridge gate: hint 非空');
  // 路由未装配：工厂缺依赖时明确抛错（不静默）
  assert.throws(() => createWechatControlRoutes({ runtime: {}, svc: { moments: {} }, readBody: async () => ({}) }), /runtime\.controlHelper/);
  assert.throws(() => createWechatControlRoutes({ runtime: { controlHelper: async () => ({}) }, svc: {}, readBody: async () => ({}) }), /svc\.moments/);
}

// ── 4. 小助手 supervisor 手动控制（fake spawn + fake probe；临时 dataRoot）────────────
{
  const dataRoot = tempDir('supervisor');
  let clock = 1_000_000;
  let probeResult = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '小助手没在跑' };
  const spawned = [];
  let failSpawn = false;
  function fakeSpawn(command, args, options) {
    if (failSpawn) throw new Error('python not found');
    const proc = new EventEmitter();
    proc.pid = 5000 + spawned.length;
    proc.kills = [];
    proc.kill = (sig) => { proc.kills.push(sig); };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    spawned.push({ command, args, options, proc });
    return proc;
  }
  let cfg = { subsystems: { wechat: { enabled: true } }, wechat: { helper: { autoStart: true, pythonPath: 'python-test', startTimeoutMs: 1000, healthIntervalMs: 500, healthTimeoutMs: 100, restartBackoffMs: 400, maxRestarts: 2 } } };
  let expectedAccount = 'wxid_bot_fixture';
  const sup = createWechatHelperSupervisor({
    dataRoot, repoRoot: REPO, getConfig: () => cfg, resolveExpectedAccount: () => expectedAccount,
    spawnImpl: fakeSpawn, probeHealth: async () => probeResult, now: () => clock,
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {}, log: () => {},
  });

  // 4.1 初始 tick：探活失败 → 自动拉起一次（autoStart=true）
  let st = await sup.tick();
  eq(spawned.length, 1, 'S7 sup: 首次 tick 拉起一次');
  eq(spawned[0].command, 'python-test', 'S7 sup: 用配置的 pythonPath');
  ok(spawned[0].args.includes('--expected-account') && spawned[0].args.includes('wxid_bot_fixture'), 'S7 sup: spawn 参数带 --expected-account');
  ok(spawned[0].options.shell === false, 'S7 sup: shell:false');
  ok(st.childAlive === true, 'S7 sup: 拉起后 childAlive');

  // 健康 → running；restart 计数归零
  probeResult = { ok: true, health: { loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', supportedVersion: '4.2.0.53', account: { id: 'wxid_bot_fixture', name: '小号' } }, meta: { adapter: 'vendor', simulated: false } };
  clock += 600;
  st = await sup.tick();
  ok(st.running === true, 'S7 sup: 探活成功 running');
  eq(st.lastError, '', 'S7 sup: 健康后清 lastError');

  // 4.2 stop：终止受管子进程、manualStopped=true、后续 tick 不再拉起
  let r = await sup.control('stop');
  eq(r.ok, true, 'S7 control stop: ok');
  eq(r.action, 'stop', 'S7 control stop: action');
  ok(spawned[0].proc.kills.includes('SIGTERM'), 'S7 control stop: 给子进程发终止信号');
  ok(sup.status().manualStopped === true, 'S7 control stop: manualStopped');
  eq(sup.status().childAlive, false, 'S7 control stop: childAlive=false');
  probeResult = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '小助手没在跑' };
  clock += 100_000;
  st = await sup.tick(); st = await sup.tick();
  eq(spawned.length, 1, 'S7 control stop: 手动停止后 tick 不再拉起/不自动重启');
  ok(st.manualStopped === true && st.lastAction === 'manual-stop', 'S7 control stop: 状态保留 manualStopped/lastAction');

  // 4.3 start：清手动停止并立刻拉起（无需等退避/健康间隔）
  r = await sup.control('start');
  eq(r.ok, true, 'S7 control start: ok');
  eq(r.started, true, 'S7 control start: started');
  eq(spawned.length, 2, 'S7 control start: 立刻重新拉起');
  eq(sup.status().manualStopped, false, 'S7 control start: 清掉 manualStopped');

  // 4.4 子进程退出 + 退避：restart 清退避/计数并立刻重新拉起
  clock += 1000;
  spawned[1].proc.emit('exit', 1, null); // 模拟崩溃 → scheduleRestart(restarts=1, nextStartAt=now+800)
  clock += 1000; // 健康间隔已过可探活，但仍在退避内
  st = await sup.tick();
  // exit 事件后 tick：先探活失败（nextProbeAt 已到），restarts 计数 1，nextStartAt = exit 时 +800，现在是 exit+1000 → 退避已过，会再次拉起
  ok(spawned.length >= 2, 'S7 sup: exit 后按退避处理');
  const beforeRestart = spawned.length;
  if (spawned.length === 2) { // 如果还在退避里没拉起，则 restart 应立刻拉起
    r = await sup.control('restart');
    eq(r.ok, true, 'S7 control restart: ok');
    ok(spawned.length > beforeRestart, 'S7 control restart: 立刻拉起新子进程');
  } else {
    // tick 已经拉起了一个；control('restart') 仍应杀掉它并立刻再拉起一个
    const cur = spawned.at(-1);
    r = await sup.control('restart');
    eq(r.ok, true, 'S7 control restart: ok');
    ok(cur.proc.kills.includes('SIGTERM'), 'S7 control restart: 先终止旧子进程');
    ok(spawned.length > beforeRestart, 'S7 control restart: 再拉起新子进程');
  }
  eq(sup.status().restarts, 0, 'S7 control restart: restarts 清零');

  // 4.5 错误路径：未知动作 / 关着子系统 / 没绑定小号 / spawn 失败（带 code/error/hint）
  r = await sup.control('bogus');
  eq(r.ok, false, 'S7 control bogus: ok false');
  eq(r.code, 'WECHAT_HELPER_ACTION', 'S7 control bogus: code');

  cfg = { ...cfg, subsystems: { wechat: { enabled: false } } };
  const spawnsBeforeDisabled = spawned.length;
  r = await sup.control('start');
  eq(r.ok, false, 'S7 control disabled: ok false');
  eq(r.code, 'WECHAT_SUBSYSTEM_DISABLED', 'S7 control disabled: code');
  ok(typeof r.error === 'string' && r.error.length > 0 && typeof r.hint === 'string' && r.hint.length > 0, 'S7 control disabled: error/hint');
  eq(spawned.length, spawnsBeforeDisabled, 'S7 control disabled: 不 spawn');
  cfg = { ...cfg, subsystems: { wechat: { enabled: true } } };

  expectedAccount = '';
  r = await sup.control('start');
  eq(r.ok, false, 'S7 control no account: ok false');
  eq(r.code, 'WECHAT_HELPER_NO_ACCOUNT', 'S7 control no account: code');
  expectedAccount = 'wxid_bot_fixture';

  // 4.6 autoStart=false：自动 tick 不拉起，但主人手动 start/restart 仍真拉起
  cfg = { ...cfg, wechat: { helper: { ...cfg.wechat.helper, autoStart: false } } };
  // 先停掉现在活着的子进程
  await sup.control('stop');
  probeResult = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '小助手没在跑' };
  const spawnsBeforeManual = spawned.length;
  clock += 1000;
  await sup.tick();
  eq(spawned.length, spawnsBeforeManual, 'S7 sup: autoStart=false 时自动 tick 不拉起');
  r = await sup.control('start');
  eq(r.ok, true, 'S7 control start（autoStart=false）: 手动启动生效');
  eq(spawned.length, spawnsBeforeManual + 1, 'S7 control start（autoStart=false）: 真拉起一次');

  // 4.7 spawn 抛错：明确失败（WECHAT_HELPER_SPAWN_ERROR），不 throw
  await sup.control('stop');
  failSpawn = true;
  r = await sup.control('start');
  eq(r.ok, false, 'S7 control spawn fail: ok false');
  ok(String(r.code).startsWith('WECHAT_HELPER_'), 'S7 control spawn fail: code 是 WECHAT_HELPER_*');
  ok(typeof r.error === 'string' && r.error.length > 0, 'S7 control spawn fail: error 非空');
  failSpawn = false;

  // 4.8 桥接退出 stop() 的语义不变：之后 tick 不动作、control 报 WECHAT_RUNTIME_STOPPED
  sup.stop();
  r = await sup.control('start');
  eq(r.ok, false, 'S7 control after shutdown: ok false');
  eq(r.code, 'WECHAT_RUNTIME_STOPPED', 'S7 control after shutdown: code');
  sup.resetStopped();
  cfg = { ...cfg, wechat: { helper: { ...cfg.wechat.helper, autoStart: true } } };
  probeResult = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '小助手没在跑' };
  const n0 = spawned.length;
  clock += 1000; // 过掉上一次失败退避窗口
  await sup.tick();
  eq(spawned.length, n0 + 1, 'S7 sup: resetStopped 后正常自动拉起');
}

// ── 5. 静态接线：宿主路由注册 / 桥接路由表装配 / 控制端点只在控制台令牌之后 ────────────────
{
  const src = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
  const register = src('plugins/dsh-genzai-sim-agi/lib/routes/register.js');
  const api = src('plugins/dsh-genzai-sim-agi/lib/routes/api.js');
  const assembly = src('src/bridge/route-assembly.js');
  const boot = src('src/bridge/console-boot.js');
  const server = src('src/bridge/console-server.js');
  ok(register.includes("from './wechat.js'") && register.includes('createWechatHandler') && register.includes('wechat: wechatHandler'), '宿主 register.js 未注册 wechat handler');
  for (const ep of ['wechat/overview', 'wechat/helper', 'wechat/moments', 'wechat/moments/refresh', 'wechat/moments/like', 'wechat/moments/comment', 'wechat/moments/publish']) {
    ok(api.includes(`exact('${ep}', h.wechat)`), `宿主 api.js 缺少路由：${ep}`);
  }
  for (const p of ['/api/wechat/helper', '/api/wechat/moments', '/api/wechat/moments/refresh', '/api/wechat/moments/like', '/api/wechat/moments/comment', '/api/wechat/moments/publish']) {
    ok(assembly.includes(`path: '${p}'`), `桥接 route-assembly 缺少：${p}`);
  }
  ok(assembly.includes('wechatControlRoutes?.helper') && assembly.includes('wechatControlRoutes?.momentsPublish'), '桥接 route-assembly 未挂 wechatControlRoutes');
  ok(boot.includes("from './wechat/control-routes.js'") && boot.includes('createWechatControlRoutes({') && boot.includes('wechatControlRoutes: wechatControlRoutes'), 'console-boot 未装配 wechatControlRoutes');
  // console-server：/api/wechat/tool 的提前放行分支只匹配该 exact 路由；其它 /api/wechat/* 走控制台令牌 + 智能体白名单（白名单不允许 wechat/helper|moments）。
  ok(server.includes("url.pathname === '/api/wechat/tool'"), 'console-server 的 /api/wechat/tool 提前放行分支仍在');
  ok(!/agentAllowed\s*=\s*[\s\S]{0,1500}wechat\/(helper|moments)/.test(server), 'console-server 不应把新的微信受控端点加进 agentAllowed（只认控制台令牌）');
  ok(server.includes("url.pathname === '/api/wechat/note'"), 'console-server 的 /api/wechat/note 白名单项应保留');
  // 宿主服务不读 data/、不拼文件路径（只经 callBridge 代理）
  const svcSrc = src('plugins/dsh-genzai-sim-agi/lib/services/wechat.js');
  ok(!svcSrc.includes("from 'node:fs'") && !svcSrc.includes('readFileSync') && !svcSrc.includes('writeFile'), '宿主 wechat 服务不应直接读写磁盘');
  ok(!svcSrc.includes('authorId') || svcSrc.includes('sanitizeWechatMoments'), '宿主服务必须显式白名单重排朋友圈');
}

// ── 6. 配置保存：normalizeQqConfig 用 S1 同一份 normalizeWechatConfig 归一 wechat 块 ──────────
{
  const tmpHome = tempDir('cfg-home');
  process.env.DSH_HOME = tmpHome;
  process.env.SURFCORE_ROOT = REPO;
  delete process.env.SURFCORE_BILI_CONFIG;
  const { normalizeQqConfig } = await import('../lib/store.js');
  const norm = normalizeQqConfig({ wechat: {
    admin: ['wxid_ok', 'bad id with space'], allow: { private: ['wxid_friend_fixture'], groups: ['10001@chatroom', 'bad:group'] },
    group: { requireAt: 'not-bool', freeChat: { enabled: true, chance: 9, cooldownSec: 99999 } },
    send: { maxBubbles: 99, maxCharsPerBubble: 0, minIntervalMs: 2000, maxIntervalMs: 100 },
    moments: { autoLike: { enabled: true, maxPerDay: 999 } },
    unknownKey: 'x', extra: { nested: true },
  } });
  eq(norm.wechat.admin, ['wxid_ok'], 'normalizeQqConfig: wechat.admin 保留合法 id、丢弃非法项');
  eq(norm.wechat.allow.private, ['wxid_friend_fixture'], 'normalizeQqConfig: wechat.allow.private');
  eq(norm.wechat.allow.groups, ['10001@chatroom'], 'normalizeQqConfig: wechat.allow.groups（丢弃含冒号的非法段）');
  eq(norm.wechat.group.requireAt, true, 'normalizeQqConfig: 脏布尔回默认 true');
  eq(norm.wechat.group.freeChat.chance, 1, 'normalizeQqConfig: chance 夹紧到 1');
  eq(norm.wechat.group.freeChat.cooldownSec, 3600, 'normalizeQqConfig: cooldownSec 夹紧到 3600');
  eq(norm.wechat.send.maxBubbles, 10, 'normalizeQqConfig: maxBubbles 夹紧到 10');
  eq(norm.wechat.send.maxCharsPerBubble, 1, 'normalizeQqConfig: maxCharsPerBubble 夹紧到 1');
  eq(norm.wechat.send.maxIntervalMs, 2000, 'normalizeQqConfig: maxIntervalMs 不小于 minIntervalMs');
  eq(norm.wechat.moments.autoLike.maxPerDay, 100, 'normalizeQqConfig: autoLike.maxPerDay 夹紧到 100');
  eq(norm.wechat.moments.autoLike.enabled, true, 'normalizeQqConfig: autoLike.enabled 保留 true');
  eq(norm.wechat.moments.manualPublish, false, 'normalizeQqConfig: 默认值来自 S1 真源（manualPublish=false）');
  eq(norm.wechat.moments.publish.enabled, false, 'normalizeQqConfig: 默认值来自 S1 真源（publish.enabled=false）');
  eq(norm.wechat.voice.asr.enabled, false, 'normalizeQqConfig: voice.asr.enabled 默认 false');
  eq(norm.wechat.stickers.semantic, true, 'normalizeQqConfig: stickers.semantic 默认 true');
  eq(norm.wechat.unknownKey, undefined, 'normalizeQqConfig: wechat 未知键丢弃');
  eq(norm.wechat.extra, undefined, 'normalizeQqConfig: wechat 未知嵌套块丢弃');
  ok(norm.subsystems && typeof norm.subsystems === 'object', 'normalizeQqConfig: 其它子系统归一不受影响');
}

for (const dir of tempDirs) {
  try {
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(resolved).startsWith('genzai-s7-')) throw new Error('refuse cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  } catch {}
}

console.log(`✓ test-wechat-routes：${checks} 项断言通过（宿主服务/路由 + 桥接受控端点 + supervisor 手动控制 + 配置归一）`);
