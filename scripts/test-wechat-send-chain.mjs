// @domain config-security,bridge
// P73-S4 R11/R12：微信发送硬闸/分条/引用/敏感与路径拦截/限频/节奏/helper失败如实报/outbox 重试不重复/重启恢复/并发串行/审计隐私。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatOutbox } from '../src/bridge/wechat/outbox.js';
import { createWechatHelperClient, WECHAT_HELPER_SEND_TIMEOUT_MS, WECHAT_HELPER_MEDIA_TIMEOUT_MS } from '../src/wechat/helper-client.js';
import { normalizeErrorResponse } from '../src/wechat/protocol.js';
import { WECHAT_MAX_TEXT_CHARS } from '../src/wechat/protocol.js';

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_FRIEND = `wechat:${ACCOUNT}:private:${FRIEND}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;

let checks = 0;
const ok = (cond, label, extra = '') => {
  checks += 1;
  if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`);
};
const eq = (a, b, label) => {
  checks += 1;
  assert.deepEqual(a, b, label);
};
const fails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}: ok 应 false`);
  assert.equal(result.code, code, `${label}: code`);
  assert.equal(typeof result.error, 'string', `${label}: error`);
  assert.equal(typeof result.hint, 'string', `${label}: hint`);
  assert.equal(normalizeErrorResponse(result).ok, true, `${label}: 失败对象符合协议`);
};

const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-send-${prefix}-`));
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
  const helper = await makeHelper(helperOptions);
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
      outbox: {
        maxAttempts: send.outbox?.maxAttempts ?? 3,
        retryBaseMs: send.outbox?.retryBaseMs ?? 100,
        maxAgeMs: send.outbox?.maxAgeMs ?? 60000,
      },
    },
  };
}
function makeService(dir, config, { start = 1_900_000_000_000, helper = undefined, helperOptions = {}, sleep = undefined, random = undefined, maxEntries = undefined } = {}) {
  let now = start;
  const sleeps = [];
  const clock = {
    get now() { return now; },
    advance(ms) { now += ms; },
  };
  const service = createWechatToolService({
    dataRoot: dir,
    getWechatConfig: () => config,
    now: () => now,
    sleep: sleep || (async (ms) => { sleeps.push(ms); }),
    random: random || (() => 0.5),
    ...(helper ? { helper } : {}),
    ...(helperOptions && Object.keys(helperOptions).length ? { helperOptions: { healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 2000, ...helperOptions } } : { helperOptions: { healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 2000 } }),
    ...(maxEntries ? { maxEntries } : {}),
  });
  return { service, clock, sleeps };
}

try {
  // ── 1. 自动分条 / 显式 bubbles / 引用 / 空 / 超长 / 超条数 / splitReplies=false ─────────
  {
    const env = await makeEnv({}, 'split');
    const config = makeConfig({ send: { maxBubbles: 3, maxCharsPerBubble: 6 } });
    const { service, sleeps } = makeService(env.dir, config);
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const call = (name, args) => service.callTool({ name, token, args });
    // 自动按句拆成 3 条（每句 4 码点，两条放不下 6）；
    const auto = await call('wx_reply', { text: '第一句。第二句。第三句。' });
    ok(auto.ok === true && auto.sent === 3 && auto.bubbles === 3 && auto.source === 'auto', '自动分条：3 条全部发出');
    eq(auto.results.map((r) => r.status), ['sent', 'sent', 'sent'], '每条气泡都 sent');
    eq(env.helper.getSent().map((s) => s.text), ['第一句。', '第二句。', '第三句。'], '自动分条按句保留全部非空白字符');
    eq(auto.messageIds.length, 3, '3 条 messageIds');
    eq(auto.channel, 'bg-window', '成功结果带 channel（mock bg-window）');
    eq(auto.foregroundTouched, false, '成功结果带 foregroundTouched=false');
    eq(new Set(auto.results.map((r) => r.clientMsgId)).size, 3, '3 条气泡各有独立 clientMsgId');
    // 自动条数超上限 → 明确错误、不截断、不发送
    const before = env.helper.getSent().length;
    const tooMany = await call('wx_reply', { text: '一。二。三。四。五。六。七。八。九。十。' });
    fails(tooMany, 'WECHAT_TOO_MANY_BUBBLES', '自动分条超 maxBubbles 报错');
    ok(String(tooMany.error).includes('不会自动截断') || String(tooMany.error).includes('超过上限'), '超条数提示不截断');
    eq(env.helper.getSent().length, before, '超条数一条都没发');
    eq(service.outbox.list().filter((e) => e.status !== 'sent').length, 0, '分条失败不残留 outbox 条目');
    // 显式单条超长
    avoids: {
      const longBubble = await call('wx_reply', { bubbles: ['1234567'] });
      fails(longBubble, 'WECHAT_BUBBLE_TOO_LONG', '显式气泡超 maxCharsPerBubble 报错');
      eq(env.helper.getSent().length, before, '显式超长一条都没发');
    }
    // 空文本 / 全空白
    fails(await call('wx_reply', { text: '   \n ' }), 'WECHAT_EMPTY_REPLY', '空白 text 拒发');
    fails(await call('wx_reply', {}), 'WECHAT_EMPTY_REPLY', '既无 text 也无 bubbles 拒发');
    fails(await call('wx_reply', { bubbles: ['  ', ''] }), 'WECHAT_EMPTY_REPLY', '全空白 bubbles 拒发');
    // 显式 bubbles 优先于 text；引用只挂第一条
    const explicit = await call('wx_reply', { text: '不应发送的 text', bubbles: ['甲', '乙'], quoteMessageId: 'wxmsg-fixture-0001' });
    ok(explicit.ok === true && explicit.sent === 2 && explicit.source === 'explicit' && explicit.bubbles === 2, '显式 bubbles 优先，2 条发出');
    const expSent = env.helper.getSent().slice(-2);
    eq(expSent.map((s) => s.text), ['甲', '乙'], '显式 bubbles 内容不被 text 覆盖');
    eq(expSent[0].quoteMessageId, 'wxmsg-fixture-0001', '引用挂第一条');
    eq(expSent[1].quoteMessageId, null, '第二条无引用');
    // splitReplies=false：整段作为一个气泡（≤4000 可发）
    config.send.splitReplies = false;
    const single = await call('wx_reply', { text: '一二三四五六七八九十' });
    ok(single.ok === true && single.source === 'single' && single.sent === 1 && single.bubbles === 1, 'splitReplies=false 整段一条');
    eq(env.helper.getSent().at(-1).text, '一二三四五六七八九十', 'splitReplies=false 不改写内容');
    config.send.splitReplies = true;
    const tooLong = await call('wx_reply', { text: '长'.repeat(WECHAT_MAX_TEXT_CHARS + 1) });
    ok(tooLong.ok === false && (tooLong.code === 'WECHAT_TOO_LONG' || tooLong.code === 'WECHAT_TEXT_TOO_LONG' || tooLong.code === 'WECHAT_TOO_MANY_BUBBLES' || tooLong.code === 'WECHAT_BUBBLE_TOO_LONG'), '超 4000 码点/上限明确报错');
    ok(tooLong.code === 'WECHAT_TOO_MANY_BUBBLES' || tooLong.code === 'WECHAT_BUBBLE_TOO_LONG' || tooLong.code === 'WECHAT_TEXT_TOO_LONG', '超长错误码可识别');
    eq(env.helper.getSent().length, before + 3, '显式2条 + splitReplies=false 1条，仅这些成功发送');
    eq(sleeps.length >= 3, true, '3 条自动分条 + 2 条显式分条之间有节奏 sleep（注入）');
  }

  // ── 2. 敏感 / 本机路径 / 凭据整批拦截，没发任何一条 ────────────────────────────
  {
    const env = await makeEnv({}, 'sensitive');
    const config = makeConfig();
    const { service } = makeService(env.dir, config);
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const call = (name, args) => service.callTool({ name, token, args });
    const cases = [
      ['C:\\Users\\me\\secret.txt', 'Windows 盘符路径'],
      ['看看 /home/me/.ssh/id_rsa', 'Unix 主目录路径'],
      ['\\\\server\\share\\secret', 'UNC 路径'],
      ['我的 api_key=abcdef123456', 'API key 赋值'],
      ['password: hunter2', 'password 赋值'],
    ];
    for (const [text, label] of cases) {
      const r = await call('wx_reply', { text });
      fails(r, 'WECHAT_SENSITIVE_BLOCKED', `敏感拦截：${label}`);
      ok(r.tool === 'wx_reply', '敏感错误带 tool');
    }
    // 多气泡里有一条敏感 → 整批一条都不发
    const mixed = await call('wx_reply', { bubbles: ['正常的一句', '密钥 token=abcdef123456'] });
    fails(mixed, 'WECHAT_SENSITIVE_BLOCKED', 'bubbles 中含敏感内容整批拦截');
    // ignored text 中带敏感、但显式 bubbles 正常：仍然拦截（不发送任何敏感内容）
    const hidden = await call('wx_reply', { text: 'C:\\Users\\me\\secret.txt', bubbles: ['正常气泡'] });
    fails(hidden, 'WECHAT_SENSITIVE_BLOCKED', '附带 text 的敏感内容也被拦');
    eq(env.helper.getSent().length, 0, '所有敏感/路径拦截均未触碰 helper 发送');
    eq(service.outbox.list().length, 0, '敏感拦截不写 outbox 条目');
    const safe = await call('wx_reply', { text: '正常聊天 3.14 和 https://example.com/a?x=1' });
    ok(safe.ok === true && env.helper.getSent().length === 1, '正常数字/URL 不被敏感规则误伤');
  }

  // ── 3. 限频（注入 now）每会话/全局/多气泡预检；节奏 min/max 注入 sleep/random ───────────
  {
    const env = await makeEnv({}, 'rate');
    const config = makeConfig({ send: { perChatPerMinute: 2, globalPerMinute: 3 } });
    const { service, clock } = makeService(env.dir, config);
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const call = (name, args) => service.callTool({ name, token, args });
    ok((await call('wx_reply', { text: 'r1' })).ok === true, '限频内第 1 条成功');
    ok((await call('wx_reply', { text: 'r2' })).ok === true, '限频内第 2 条成功');
    const limited = await call('wx_reply', { text: 'r3' });
    fails(limited, 'WECHAT_RATE_LIMITED', '每会话 2 条/分 → 第 3 条被限');
    ok(Number(limited.retryAfterMs) > 0, 'WECHAT_RATE_LIMITED 带 retryAfterMs');
    eq(env.helper.getSent().length, 2, '被限频后没有实际发送第 3 条');
    clock.advance(61000);
    // 多气泡预检：窗口剩 2 条，要发 3 条 → 整批拒绝，一条不发
    const batchLimited = await call('wx_reply', { bubbles: ['b1', 'b2', 'b3'] });
    fails(batchLimited, 'WECHAT_RATE_LIMITED', '多气泡额度不足整批预检拒绝');
    ok(Number(batchLimited.retryAfterMs) > 0, '批量预检限频也带 retryAfterMs');
    eq(env.helper.getSent().length, 2, '批量预检拒绝后一条都没发');
    const two = await call('wx_reply', { bubbles: ['b1', 'b2'] });
    ok(two.ok === true && two.sent === 2, '额度正好 2 条时可发 2 条');

    // 全局限频跨会话：perChat 高、global=1
    const envG = await makeEnv({}, 'rate-global');
    const configG = makeConfig({ send: { perChatPerMinute: 10, globalPerMinute: 1 } });
    const g = makeService(envG.dir, configG);
    const tokenG = g.service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const gcall = (name, args) => g.service.callTool({ name, token: tokenG, args });
    ok((await gcall('wx_reply', { text: 'g1' })).ok === true, '全局第 1 条成功');
    const globalLimited = await gcall('wx_send_message', { chatKey: KEY_GROUP, text: 'g2' });
    fails(globalLimited, 'WECHAT_RATE_LIMITED', '全局 1 条/分，跨会话第 2 条被限');
    ok(Number(globalLimited.retryAfterMs) > 0, '全局限频带 retryAfterMs');
    eq(envG.helper.getSent().length, 1, '全局被限后群消息没发');
  }
  {
    const env = await makeEnv({ defaultSend: { ok: true, channel: 'uia', foregroundTouched: true } }, 'pace');
    const config = makeConfig({ send: { minIntervalMs: 100, maxIntervalMs: 300, maxBubbles: 4, perChatPerMinute: 10 } });
    const { service, sleeps } = makeService(env.dir, config, { random: () => 0.5 });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const result = await service.callTool({ name: 'wx_reply', token, args: { bubbles: ['一', '二', '三'] } });
    ok(result.ok === true && result.sent === 3, '3 条节奏发送成功');
    eq(sleeps, [200, 200], '条间节奏 = min+(max-min)*random = 200ms，只在气泡之间 2 次');
    eq(result.channel, 'uia', '成功结果如实带 uia 通道');
    eq(result.foregroundTouched, true, '成功结果如实带 foregroundTouched=true');
    eq(result.channels, ['uia', 'uia', 'uia'], 'channels 逐条通道');
    // 多通道混合时 channel 取第一条已发送的通道，foregroundTouched 取 OR
    env.helper.queueSend({ ok: true, channel: 'bg-window', foregroundTouched: false });
    const mixed = await service.callTool({ name: 'wx_reply', token, args: { bubbles: ['四', '五'] } });
    ok(mixed.ok === true, '混合通道 2 条成功');
    eq(mixed.channel, 'bg-window', 'channel=第一条气泡通道');
    eq(mixed.channels, ['bg-window', 'uia'], 'channels 记录每条实际通道');
    eq(mixed.foregroundTouched, true, 'foregroundTouched=任一条碰过前台即 true');
  }

  // ── 4. helper 明确失败如实返回；不自动重试；账号不匹配/版本闸不发 ────────────────
  {
    const env = await makeEnv({}, 'explicit-fail');
    const config = makeConfig();
    const { service, clock } = makeService(env.dir, config);
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const call = (name, args) => service.callTool({ name, token, args });
    env.helper.queueSend({ ok: false, code: 'WECHAT_FOREGROUND_DENIED', error: '需要前台但被拒', hint: '主人未允许兜底', channel: 'unknown', foregroundTouched: false });
    const denied = await call('wx_reply', { text: '前台被拒消息' });
    fails(denied, 'WECHAT_FOREGROUND_DENIED', 'FOREGROUND_DENIED 如实返回');
    eq(denied.sent, 0, '被拒 sent=0 不谎报');
    eq(denied.retryScheduled, false, 'helper 明确拒绝不自动重试');
    eq(denied.results[0].status, 'failed', 'outbox 条目终态 failed');
    let attemptsAfterDenied = env.helper.getSent().length;
    clock.advance(1000);
    const retryNoop = await service.processWechatOutbox();
    eq(retryNoop.processed, 0, 'helper 明确失败后 processWechatOutbox 不自动重放旧 clientMsgId');
    eq(env.helper.getSent().length, attemptsAfterDenied, '没有再次触碰 helper 发送');
    // 修好状态后旧 id 重放也会得旧失败（S3 语义）；S4 不自动重试；补发必须新调用新 id。
    const fresh = await call('wx_reply', { text: '修好后重新说' });
    ok(fresh.ok === true && fresh.sent === 1, '重新调用生成新 clientMsgId 后成功');
    ok(fresh.results[0].clientMsgId !== denied.results[0].clientMsgId, '重新发送使用新 clientMsgId');
    // 发送结果未知：不重试、不谎报
    env.helper.queueSend({ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '没读到消息 id', hint: '先只读对账', channel: 'unknown', foregroundTouched: true });
    const unknown = await call('wx_reply', { text: '可能已发出' });
    fails(unknown, 'WECHAT_SEND_UNKNOWN', 'SEND_UNKNOWN 如实返回');
    eq(unknown.sent, 0, '未知 sent=0');
    eq(unknown.retryScheduled, false, '未知不安排自动重试');
    ok(unknown.hint.includes('不要重复') || unknown.hint.includes('对账'), '未知 hint 提醒不要重发/先对账');
    const countAtUnknown = env.helper.getSent().length;
    const unknownEntry = service.outbox.list().find((e) => e.status === 'unknown');
    ok(unknownEntry && unknownEntry.lastErrorCode === 'WECHAT_SEND_UNKNOWN', 'outbox 记 unknown 状态');
    clock.advance(100000);
    await service.processWechatOutbox();
    await service.processWechatOutbox();
    eq(env.helper.getSent().length, countAtUnknown, 'SEND_UNKNOWN 重复 processWechatOutbox 不重发');
    // 明确未发出：版本不符（桥接健康检查先挡，不触碰 helper 发送）
    env.helper.setHealth({ wechatVersion: '4.2.1.1' });
    const beforeVersion = env.helper.getSent().length;
    const versionFail = await call('wx_reply', { text: '版本不符不该发' });
    fails(versionFail, 'WECHAT_VERSION_UNSUPPORTED', '版本不符如实拒绝');
    eq(versionFail.sent, 0, '版本不符 sent=0');
    eq(env.helper.getSent().length, beforeVersion, '版本闸拒绝不触碰发送');
    fails(await call('wx_status'), 'WECHAT_VERSION_UNSUPPORTED', 'wx_status 版本不符如实报错');
    env.helper.setHealth({ wechatVersion: '4.2.0.53' });
    // 账号不匹配：令牌账号与 helper 当前账号不一致 → 桥接侧 ACCOUNT_MISMATCH，不发不读
    env.helper.setHealth({ account: { id: 'wxid_other_account', name: '别的小号' } });
    const beforeAccount = env.helper.getSent().length;
    const acctFail = await call('wx_reply', { text: '账号不一致不该发' });
    fails(acctFail, 'WECHAT_ACCOUNT_MISMATCH', 'helper 登录账号与令牌账号不一致 → 拒发');
    eq(acctFail.sent, 0, '账号不一致 sent=0');
    eq(env.helper.getSent().length, beforeAccount, '账号不一致不触碰发送');
    fails(await call('wx_list_chats'), 'WECHAT_ACCOUNT_MISMATCH', '账号不一致不读会话');
    // 未登录
    env.helper.setHealth({ loggedIn: false, account: null });
    const loginFail = await call('wx_reply', { text: '未登录不该发' });
    fails(loginFail, 'WECHAT_NOT_LOGGED_IN', '未登录如实拒发');
    eq(loginFail.sent, 0, '未登录 sent=0');
    eq(env.helper.getSent().length, beforeAccount, '未登录不触碰发送');
    env.helper.setHealth({ loggedIn: true, account: { id: ACCOUNT, name: '小助手（夹具）' }, wechatVersion: '4.2.0.53' });
  }

  // ── 5. outbox：HELPER_NOT_RUNNING 有界重试、跨重启恢复不重复、并发 process 不重复 ────────
  {
    const dir = tempDir('retry');
    const config = makeConfig({ send: { outbox: { maxAttempts: 3, retryBaseMs: 100, maxAgeMs: 60000 } } });
    const first = makeService(dir, config, { start: 1_910_000_000_000 });
    const token = first.service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const initial = await first.service.callTool({ name: 'wx_reply', token, args: { text: '离线重试消息' } });
    fails(initial, 'WECHAT_HELPER_NOT_RUNNING', 'helper 未运行 → 首次发送失败');
    eq(initial.sent, 0, 'helper 未运行 sent=0');
    eq(initial.retryScheduled, true, '可安全重试的 HELPER_NOT_RUNNING 进入 retry_wait');
    ok(Number(initial.retryAfterMs) > 0, '重试带 retryAfterMs');
    const entriesAfterFirst = first.service.outbox.list();
    eq(entriesAfterFirst.length, 1, 'outbox 留下 1 条待重试');
    eq(entriesAfterFirst[0].status, 'retry_wait', 'outbox 状态 retry_wait');
    eq(entriesAfterFirst[0].attempts, 1, '首次失败 attempts=1');
    const cid = entriesAfterFirst[0].clientMsgId;
    eq(entriesAfterFirst[0].nextAttemptAt, first.clock.now + 100, '退避 nextAttemptAt = now + retryBaseMs');
    // 未到退避时间：process 不发送
    const early = await first.service.processWechatOutbox();
    eq(early.processed, 0, '未到 nextAttemptAt 不尝试');
    // 起 helper（模拟重启后小助手可用），推进时钟到退避时间，新建 service 实例（重启恢复）
    const helper = await makeHelper({ defaultSend: { ok: true, channel: 'bg-window', foregroundTouched: false, sleepMs: 20 } });
    writeHelperState(dir, helper);
    first.clock.advance(100);
    const second = makeService(dir, config, { start: first.clock.now });
    // 用包装 helper 统计同时 in-flight 数，验证全局串行与不重复。
    const rawClient = createWechatHelperClient({ dataRoot: dir, healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 2000 });
    let inFlight = 0; let maxInFlight = 0;
    const wrapped = {
      ...rawClient,
      sendText: async (req) => {
        inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        try { return await rawClient.sendText(req); } finally { inFlight -= 1; }
      },
    };
    const third = makeService(dir, config, { start: first.clock.now, helper: wrapped });
    // 注意：second 用同一 dataRoot，未使用前不会写盘；并发 process 用 third（带包装 helper）。
    const results = [];
    results.push(third.service.processWechatOutbox());
    results.push(third.service.processWechatOutbox());
    results.push(third.service.processWechatOutbox());
    // 再构造一个“同时”的实例在锁外跑一遍（同进程全局锁只在各自实例内，这里等上面结束再跑）
    const settled = await Promise.all(results);
    eq(settled.reduce((sum, r) => sum + r.sent, 0), 1, '并发 3 次 processWechatOutbox 一共只发出 1 条');
    eq(maxInFlight, 1, '发送全程串行（maxInFlight=1）');
    eq(helper.getSent().length, 1, 'helper 只收到 1 次发送');
    eq(helper.getSent()[0].text, '离线重试消息', '重试内容正确');
    eq(helper.getSent()[0].clientMsgId, cid, '重试复用同一 clientMsgId（helper 从未见过它，安全）');
    eq(helper.getSent()[0].chatId, OWNER, '重试目标正确');
    const sentEntry = third.service.outbox.list()[0];
    eq(sentEntry.status, 'sent', '重试成功后 outbox=sent');
    eq(sentEntry.attempts, 2, '重试成功后 attempts=2');
    ok(Array.isArray(sentEntry.messageIds) && sentEntry.messageIds.length === 1 && sentEntry.messageIds[0], 'sent 记录 messageIds');
    const payloadAfter = JSON.parse(fs.readFileSync(path.join(dir, 'wechat', 'outbox-payloads.json'), 'utf8'));
    eq(Object.keys(payloadAfter.payloads || {}).length, 0, '成功后 payload 清除（不保留正文）');
    // 重启后的新实例再 process：不重发
    const fourth = makeService(dir, config, { start: first.clock.now });
    const again = await fourth.service.processWechatOutbox();
    eq(again.processed, 0, '重启后再次 processWechatOutbox 不重发已成功消息');
    eq(helper.getSent().length, 1, '重启后 outbox 不重发已成功消息');
    // 再跑一次原实例也不会重发
    await third.service.processWechatOutbox();
    eq(helper.getSent().length, 1, '重复 process 成功条目不重发');
    // 审计：重试有记录且不含正文/令牌
    const auditText = fs.readFileSync(path.join(dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(auditText.includes('"source":"outbox"') && auditText.includes('"retry":true'), '审计记录 outbox 重试');
    ok(!auditText.includes(token) && !auditText.includes('离线重试消息') && !auditText.includes(OWNER), '重试审计不含令牌/正文/完整 wxid');
    // 新一次显式工具调用会生成新 clientMsgId 并发送（与 outbox 重试无关）。
    const sentViaTool = await fourth.service.callTool({ name: 'wx_reply', token: fourth.service.tokenStore.list().find((r) => r.key === KEY_OWNER).token, args: { text: '新一次显式发送' } });
    ok(sentViaTool.ok === true && sentViaTool.sent === 1, '新一次工具调用生成新消息并成功');
    eq(helper.getSent().length, 2, 'helper 计数=1 重试 +1 新工具调用');
  }

  // ── 5b. 有界重试：maxAttempts 耗尽 / maxAge 过期 / 重启恢复 sending→unknown 不重发 ──────────
  {
    const dir = tempDir('maxattempts');
    const config = makeConfig({ send: { outbox: { maxAttempts: 2, retryBaseMs: 100, maxAgeMs: 60000 } } });
    const { service, clock } = makeService(dir, config, { start: 1_920_000_000_000 });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const first = await service.callTool({ name: 'wx_reply', token, args: { text: '重试两次上限' } });
    fails(first, 'WECHAT_HELPER_NOT_RUNNING', '首次失败（无 helper）');
    clock.advance(100);
    const second = await service.processWechatOutbox();
    eq(second.processed, 1, '到期只处理 1 条');
    eq(second.failed, 1, 'maxAttempts=2 时第 2 次失败进入终态 failed');
    const entry = service.outbox.list()[0];
    eq(entry.status, 'failed', '耗尽后 outbox=failed');
    eq(entry.attempts, 2, 'attempts 停在 maxAttempts=2');
    eq(entry.lastErrorCode, 'WECHAT_HELPER_NOT_RUNNING', '耗尽保留最后错误码');
    clock.advance(1000);
    const later = await service.processWechatOutbox();
    eq(later.processed, 0, '耗尽后不再重试');
    eq(service.outbox.list()[0].attempts, 2, 'attempts 不再增长');

    const dirAge = tempDir('maxage');
    const configAge = makeConfig({ send: { outbox: { maxAttempts: 5, retryBaseMs: 100, maxAgeMs: 1000 } } });
    const ageSvc = makeService(dirAge, configAge, { start: 1_930_000_000_000 });
    const ageToken = ageSvc.service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    await ageSvc.service.callTool({ name: 'wx_reply', token: ageToken, args: { text: '会过期的消息' } });
    ageSvc.clock.advance(1000);
    const expired = await ageSvc.service.processWechatOutbox();
    eq(expired.processed, 1, '超龄条目被处理（判定过期）');
    eq(ageSvc.service.outbox.list()[0].status, 'failed', '超龄终态 failed');
    eq(ageSvc.service.outbox.list()[0].lastErrorCode, 'WECHAT_OUTBOX_EXPIRED', '超龄错误码 WECHAT_OUTBOX_EXPIRED');
  }
  {
    const dir = tempDir('crash');
    const outbox = createWechatOutbox({ dataRoot: dir });
    const enq = outbox.enqueueBatch({
      batchId: 'wb-crash-0001', chatKey: KEY_OWNER, chatId: OWNER, chatType: 'private', account: ACCOUNT,
      items: [{ clientMsgId: 'wcm-crash-test-0001', text: '崩溃在途不重发' }], now: 1_940_000_000_000,
    });
    ok(enq.ok === true, '准备 sending 条目');
    const attempted = outbox.nextAttempt('wcm-crash-test-0001', 1_940_000_000_001);
    eq(attempted.status, 'sending', 'outbox 写入 sending（发送前落盘）');
    const helper = await makeHelper();
    writeHelperState(dir, helper);
    const config = makeConfig();
    const { service, clock } = makeService(dir, config, { start: 1_940_000_000_005 });
    const recovered = await service.processWechatOutbox();
    eq(recovered.processed, 0, '重启恢复的 sending 条目不会自动重发');
    const entry = service.outbox.list().find((e) => e.clientMsgId === 'wcm-crash-test-0001');
    eq(entry.status, 'unknown', '重启恢复时 sending → unknown（保守）');
    eq(entry.lastErrorCode, 'WECHAT_SEND_UNKNOWN', '恢复 unknown 错误码');
    eq(helper.getSent().length, 0, '崩溃在途条目不触碰 helper 发送');
    const payload = JSON.parse(fs.readFileSync(path.join(dir, 'wechat', 'outbox-payloads.json'), 'utf8'));
    eq(Object.keys(payload.payloads || {}).length, 0, 'unknown 终态清除 payload');
    clock.advance(999999);
    await service.processWechatOutbox();
    eq(helper.getSent().length, 0, '恢复 unknown 后永不自动重发');
  }

  // ── 5c. outbox 容量上限 / 并发同会话串行 ─────────────────────────────────────
  {
    const dir = tempDir('full');
    const config = makeConfig();
    const { service } = makeService(dir, config, { maxEntries: 2 });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const two = await service.callTool({ name: 'wx_reply', token, args: { bubbles: ['一', '二'] } });
    fails(two, 'WECHAT_HELPER_NOT_RUNNING', '无 helper 时 2 条入队重试');
    eq(service.outbox.list().length, 2, 'outbox 已满 2 条（上限 2）');
    const full = await service.callTool({ name: 'wx_reply', token, args: { text: '第三条' } });
    fails(full, 'WECHAT_OUTBOX_FULL', 'outbox 满时拒新消息');
    eq(service.outbox.list().length, 2, '拒绝后 outbox 仍有界 2 条');
  }
  {
    const env = await makeEnv({ defaultSend: { ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 40 } }, 'serial');
    const config = makeConfig({ send: { perChatPerMinute: 20, globalPerMinute: 50 } });
    const rawClient = createWechatHelperClient({ dataRoot: env.dir, healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 2000 });
    let inFlight = 0; let maxInFlight = 0;
    const wrapped = {
      ...rawClient,
      sendText: async (req) => {
        inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        try { return await rawClient.sendText(req); } finally { inFlight -= 1; }
      },
    };
    const { service } = makeService(env.dir, config, { helper: wrapped });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const [a, b] = await Promise.all([
      service.callTool({ name: 'wx_reply', token, args: { text: '并发一' } }),
      service.callTool({ name: 'wx_reply', token, args: { text: '并发二' } }),
    ]);
    ok(a.ok === true && b.ok === true, '并发两次 wx_reply 都成功');
    eq(maxInFlight, 1, '同会话/所有发送串行（不会同时进 helper）');
    eq(env.helper.getSent().length, 2, '两条不同工具调用都真实发送（各自新 clientMsgId）');
    ok(a.results[0].clientMsgId !== b.results[0].clientMsgId, '两次独立发送的 clientMsgId 不同');
    ok(a.results[0].foregroundTouched === true && b.results[0].foregroundTouched === true, '并发结果如实带 foregroundTouched=true');
  }

  // ── 6. Send timeout → SEND_UNKNOWN 不盲重试 ────────────────────────────────
  {
    const env = await makeEnv({}, 'timeout');
    env.helper.queueSend({ ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 350 });
    const config = makeConfig();
    const rawClient = createWechatHelperClient({ dataRoot: env.dir, healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 40 });
    const { service, clock } = makeService(env.dir, config, { helper: rawClient });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const res = await service.callTool({ name: 'wx_reply', token, args: { text: '超时可能已发出' } });
    fails(res, 'WECHAT_SEND_UNKNOWN', '发送超时按结果未知返回');
    eq(res.sent, 0, '超时 sent=0');
    eq(res.retryScheduled, false, '超时不自动重试');
    const entry = service.outbox.list()[0];
    eq(entry.status, 'unknown', '超时 outbox=unknown');
    const attemptsNow = env.helper.getSent().length;
    clock.advance(5000);
    await service.processWechatOutbox();
    await new Promise((resolve) => setTimeout(resolve, 380));
    eq(env.helper.getSent().length, attemptsNow, '超时 unknown 后不重发（helper 只收到最初一次尝试）');
  }

  // ── 7. S8 阶段2C：桥接→helper 发送超时对齐（>30s 仍成功；真超 240s 才 UNKNOWN；outbox/审计 sent） ──
  {
    ok(WECHAT_HELPER_SEND_TIMEOUT_MS === 240000, 'helper-client 导出默认发送超时 240000ms');
    const defDir = tempDir('t-def');
    const defClient = createWechatHelperClient({ dataRoot: defDir });
    ok(defClient.sendTimeoutMs === 240000, 'helper-client 默认 sendTimeoutMs=240000（旧 30000）');
    ok(defClient.timeoutMs === 15000 && defClient.healthTimeoutMs === 3000, '通用读超时/健康超时默认值不受影响（15000/3000）');
    const defClient2 = createWechatHelperClient({ dataRoot: defDir, timeoutMs: 1500, healthTimeoutMs: 1500 });
    ok(defClient2.sendTimeoutMs === 240000, 'healthTimeoutMs=1500 不会把 sendTimeoutMs 拖回 30s');
    const svcDef = createWechatToolService({ dataRoot: tempDir('t-svc-def'), getWechatConfig: () => ({ helper: { healthTimeoutMs: 1500 } }) });
    ok(svcDef.helper.sendTimeoutMs === 240000, 'tool-service 默认 sendTimeoutMs=240000（不被 healthTimeoutMs 拖回 30s）');
    const svcDef2 = createWechatToolService({ dataRoot: tempDir('t-svc-def2'), getWechatConfig: () => ({ helper: { healthTimeoutMs: 60000 } }) });
    ok(svcDef2.helper.sendTimeoutMs === 240000, 'healthTimeoutMs=60000 时 sendTimeoutMs 仍 240000');
    const svcDef3 = createWechatToolService({ dataRoot: tempDir('t-svc-def3'), getWechatConfig: () => ({ helper: { healthTimeoutMs: 1500 } }), helperOptions: { sendTimeoutMs: 4500 } });
    ok(svcDef3.helper.sendTimeoutMs === 4500, 'helperOptions.sendTimeoutMs 仍可显式覆盖（测试注入小超时）');
    // S8 阶段2D：取媒体超时 120s（vendor 界面拉取原件最长 60s + 开销），通用读超时仍 15s
    ok(WECHAT_HELPER_MEDIA_TIMEOUT_MS === 120000, 'helper-client 导出媒体读取超时 120000ms');
    ok(defClient.mediaTimeoutMs === 120000, 'helper-client 默认 mediaTimeoutMs=120000');
    ok(defClient.sendTimeoutMs === 240000 && defClient.timeoutMs === 15000, '媒体超时不改变发送 240s / 通用读 15s 默认值');
    ok(svcDef.helper.mediaTimeoutMs === 120000, 'tool-service 默认 helper.mediaTimeoutMs=120000（不被 healthTimeoutMs 拖小）');
    const svcDef4 = createWechatToolService({ dataRoot: tempDir('t-svc-def4'), getWechatConfig: () => ({ helper: { healthTimeoutMs: 1500 } }), helperOptions: { mediaTimeoutMs: 6500 } });
    ok(svcDef4.helper.mediaTimeoutMs === 6500, 'helperOptions.mediaTimeoutMs 仍可显式覆盖');
  }
  {
    // getMedia 用 mediaTimeoutMs（120s）而不是通用 timeoutMs（15s）：用本地 HTTP 服务 + ÷300 缩放计时验证。
    // 模拟 80s 响应（<120s 媒体上限、>15s 通用读上限）→ 仍成功；模拟 130s（>120s）→ WECHAT_TIMEOUT。
    let delayMs = 80000;
    const srv = http.createServer((req, res) => {
      res.on('error', () => {});
      const t = setTimeout(() => {
        try {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, media: { mediaId: 'fid-1', type: 'image', mime: 'image/png', sizeBytes: 8, durationMs: 0, width: 1, height: 1, path: path.resolve(tempDir('t-media'), 'x.png') } }));
        } catch { /* client already timed out */ }
      }, delayMs);
      t.unref?.();
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const client = createWechatHelperClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'test-token-abcdefghijklmnopqrstuvwxyz0123456789' });
    ok(client.mediaTimeoutMs === 120000 && client.timeoutMs === 15000, 'getMedia 客户端：媒体 120s / 通用 15s');
    const realSetTimeout = globalThis.setTimeout;
    let okRes;
    let timeoutRes;
    try {
      const origSetTimeout = realSetTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, Math.max(1, Math.floor(Number(ms || 0) / 300)), ...args);
      okRes = await client.getMedia('msg-fixture-1', 'fid-1');
      delayMs = 130000;
      timeoutRes = await client.getMedia('msg-fixture-1', 'fid-1');
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    ok(okRes.ok === true && okRes.media && okRes.media.mime === 'image/png', '模拟 80s 的 getMedia（>旧 15s 通用读超时，<新 120s）成功返回');
    ok(timeoutRes.ok === false && timeoutRes.code === 'WECHAT_TIMEOUT', '模拟 130s（>新 120s 媒体上限）→ WECHAT_TIMEOUT');
    await new Promise((resolve) => new Promise((r) => realSetTimeout(r, 20)).then(() => srv.close(resolve)));
  }
  {
    // 用全局 setTimeout 缩放（÷300）模拟真实长耗时：mock helper 的 sleepMs=41000 → 真实约 137ms；
    // 默认 sendTimeoutMs=240000 → 约 800ms 才超时；旧默认 30000 → 约 100ms 就会先超时失败。
    const env = await makeEnv({ sendScript: [{ ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 41000 }] }, 'long41');
    const config = makeConfig();
    const svc = createWechatToolService({ dataRoot: env.dir, getWechatConfig: () => config });
    const token = svc.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const realSetTimeout = globalThis.setTimeout;
    const scale = 300;
    let res;
    let realElapsed = 0;
    try {
      globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.max(1, Math.floor(Number(ms || 0) / scale)), ...args);
      const t0 = Date.now();
      res = await svc.callTool({ name: 'wx_reply', token, args: { text: '慢一点也等它发完' } });
      realElapsed = Date.now() - t0;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    ok(realElapsed >= 100, `缩放计时确实等了模拟的 41s 发送（真实 ${realElapsed}ms）`);
    ok(res.ok === true && res.sent === 1 && res.failed === 0, 'helper 发送 41s（模拟；超过旧 30s 上限）仍正常返回成功', JSON.stringify(res));
    eq(env.helper.getSent().length, 1, 'helper 实际只收到 1 次发送（无重复/无自动重试）');
    const entry = svc.outboxSnapshot().find((e) => e.chatKey === KEY_OWNER);
    ok(Boolean(entry) && entry.status === 'sent' && entry.lastErrorCode === undefined, 'outbox 最终状态 sent（不是 unknown）', JSON.stringify(entry));
    ok(entry.messageId === res.messageIds[0] && res.channel === 'uia' && res.foregroundTouched === true, '结果带 messageId/channel/foregroundTouched');
    const auditLines = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const replyAudits = auditLines.filter((a) => a.source === 'wx_reply');
    ok(replyAudits.some((a) => a.ok === true && a.sent === 1 && a.failed === 0 && !a.code), '审计：wx_reply 最终记录 ok=true/sent=1/failed=0（不是 FAIL SEND_UNKNOWN）', JSON.stringify(replyAudits));
    ok(!replyAudits.some((a) => a.ok === false || a.code === 'WECHAT_SEND_UNKNOWN'), '审计没有提前记 WECHAT_SEND_UNKNOWN / failed');
    ok(!JSON.stringify(replyAudits).includes('慢一点也等它发完') && !JSON.stringify(replyAudits).includes(token), '审计不含正文/令牌');
  }
  {
    // 真正超过新上限（模拟 300s > 240s）→ 才 WECHAT_SEND_UNKNOWN / outbox unknown
    const env = await makeEnv({ sendScript: [{ ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 300000 }] }, 'long300');
    const config = makeConfig();
    const svc = createWechatToolService({ dataRoot: env.dir, getWechatConfig: () => config });
    const token = svc.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const realSetTimeout = globalThis.setTimeout;
    const scale = 300;
    let res;
    try {
      globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.max(1, Math.floor(Number(ms || 0) / scale)), ...args);
      res = await svc.callTool({ name: 'wx_reply', token, args: { text: '超过新上限的发送' } });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    ok(res.ok === false && res.code === 'WECHAT_SEND_UNKNOWN', '发送超过新上限（模拟 300s > 240s）→ WECHAT_SEND_UNKNOWN', JSON.stringify(res));
    const entry = svc.outboxSnapshot().find((e) => e.chatKey === KEY_OWNER);
    ok(Boolean(entry) && entry.status === 'unknown' && entry.lastErrorCode === 'WECHAT_SEND_UNKNOWN', '超过新上限：outbox=unknown（不自动重发）', JSON.stringify(entry));
    const auditLines = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const failAudit = auditLines.filter((a) => a.source === 'wx_reply' && a.ok === false);
    ok(failAudit.length >= 1 && failAudit[0].code === 'WECHAT_SEND_UNKNOWN', '审计记录 WECHAT_SEND_UNKNOWN failed=1');
    // 等 mock helper 的 sleep 结束（真实约 1000ms）再结束，避免定时器落在后续用例/清理里
    await new Promise((r) => realSetTimeout(r, 1200));
    const snap = svc.outboxSnapshot().find((e) => e.chatKey === KEY_OWNER);
    ok(snap.status === 'unknown' && snap.lastErrorCode === 'WECHAT_SEND_UNKNOWN', '即使 helper 稍后才返回成功，桥接超时后 outbox 不再被改回 sent（unknown 不自动重放）');
  }

  console.log(`\n✅ test-wechat-send-chain 通过（${checks} 项断言）`);
} catch (error) {
  console.error(`\n❌ test-wechat-send-chain 失败（已执行 ${checks} 项断言）：${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  for (const helper of helpers) { try { await helper.stop(); } catch { /* ignore */ } }
  for (const dir of tempDirs) {
    try {
      const resolved = path.resolve(dir);
      const tmpBase = path.resolve(os.tmpdir()) + path.sep;
      if (resolved.startsWith(tmpBase) && path.basename(resolved).startsWith('genzai-s4-send-')) fs.rmSync(resolved, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}
