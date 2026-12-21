// @domain config-security,bridge
// P74-S9 R29：微信草稿占位（"正在输入"实验，默认关）——Node 侧：配置/协议/helper-client/tool-service/outbox 透传、安全回退、关闭回归（全 mock，不碰真实微信）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_WECHAT_CONFIG, normalizeWechatConfig } from '../src/wechat/config.js';
import { validateSendRequest, WECHAT_TYPING_DRAFT_MIN_HOLD_MS, WECHAT_TYPING_DRAFT_MAX_HOLD_MS } from '../src/wechat/protocol.js';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatHelperClient } from '../src/wechat/helper-client.js';
import { computeBubbleDelay } from '../src/pacing.js';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(FIXTURES, rel), 'utf8'));

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;

let checks = 0;
const ok = (cond, label, extra = '') => {
  checks += 1;
  if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`);
};
const eq = (a, b, label) => {
  checks += 1;
  assert.deepEqual(a, b, label);
};

const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-r29-draft-${prefix}-`));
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
async function makeEnv(helperOptions = {}, prefix = 'env') {
  const dir = tempDir(prefix);
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, ...helperOptions });
  helpers.push(helper);
  writeHelperState(dir, helper);
  return { dir, helper };
}
// 统一 pacing（与生产同形状）：确定性随机 0.5；首条 firstDelayMs=800，条间按前一条字数。
const PACING = Object.freeze({
  enabled: true, firstDelayMs: 800, gapBaseMs: 800, perCharMinMs: 100, perCharMaxMs: 100,
  jitterMinMs: 0, jitterMaxMs: 0, gapMinMs: 1200, gapMaxMs: 15000, mediaDelayMs: 600,
});
const R05 = () => 0.5;
const expectedHold = (text) => Math.max(800, Math.min(15000, computeBubbleDelay({ kind: 'text', text }, PACING, R05)));
function makeConfig({ send = {} } = {}) {
  return {
    admin: [OWNER],
    allow: { private: [FRIEND], groups: [GROUP] },
    deny: { users: [] },
    send: {
      splitReplies: send.splitReplies ?? false,
      maxBubbles: send.maxBubbles ?? 4,
      maxCharsPerBubble: send.maxCharsPerBubble ?? 180,
      minIntervalMs: send.minIntervalMs ?? 800,
      maxIntervalMs: send.maxIntervalMs ?? 2200,
      perChatPerMinute: send.perChatPerMinute ?? 20,
      globalPerMinute: send.globalPerMinute ?? 50,
      ...(send.typingDraft !== undefined ? { typingDraft: send.typingDraft } : {}),
      outbox: { maxAttempts: 3, retryBaseMs: send.retryBaseMs ?? 100, maxAgeMs: 60000 },
    },
  };
}
const DRAFT_ON = Object.freeze({ enabled: true, minHoldMs: 800, maxHoldMs: 15000 });
const DRAFT_OFF = Object.freeze({ enabled: false, minHoldMs: 800, maxHoldMs: 15000 });
function makeService(dir, config, { helper = undefined, pacing = PACING, start = 1_900_000_000_000 } = {}) {
  let now = start;
  const sleeps = [];
  const clock = {
    get now() { return now; },
    advance(ms) { now += ms; },
  };
  const options = {
    dataRoot: dir,
    getWechatConfig: () => config,
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); },
    random: R05,
    helperOptions: { healthTimeoutMs: 500, timeoutMs: 1000, sendTimeoutMs: 2000 },
    ...(typeof pacing === 'function' ? { getPacingConfig: pacing } : (pacing ? { getPacingConfig: () => pacing } : {})),
    ...(helper ? { helper } : {}),
  };
  const service = createWechatToolService(options);
  return { service, clock, sleeps };
}
const makeCall = (service, key = KEY_OWNER) => {
  const token = service.issueWechatSessionToken({ key }).token;
  return (name, args) => service.callTool({ name, token, args });
};
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

try {
  // ── 1. 配置默认/归一/上限/示例 ──────────────────────────────────────────────
  {
    eq(DEFAULT_WECHAT_CONFIG.send.typingDraft, { enabled: false, minHoldMs: 800, maxHoldMs: 15000 }, '默认关：typingDraft.enabled=false');
    ok(Object.isFrozen(DEFAULT_WECHAT_CONFIG.send.typingDraft), '默认 typingDraft 冻结');
    const d = normalizeWechatConfig({});
    eq(d.send.typingDraft, { enabled: false, minHoldMs: 800, maxHoldMs: 15000 }, '空配置归一为默认关');
    ok(normalizeWechatConfig({ send: { typingDraft: { enabled: 'true' } } }).send.typingDraft.enabled === false, '布尔只认真 true（字符串 true 不开启）');
    ok(normalizeWechatConfig({ send: { typingDraft: { enabled: 1 } } }).send.typingDraft.enabled === false, '数字 1 不开启');
    eq(normalizeWechatConfig({ send: { typingDraft: { enabled: true, minHoldMs: 1, maxHoldMs: 999999 } } }).send.typingDraft,
      { enabled: true, minHoldMs: 200, maxHoldMs: 15000 }, '开启时上下限夹到 200..15000');
    eq(normalizeWechatConfig({ send: { typingDraft: { enabled: true, minHoldMs: 5000, maxHoldMs: 1000 } } }).send.typingDraft,
      { enabled: true, minHoldMs: 1000, maxHoldMs: 1000 }, 'min>max 的脏配置把 min 收到 max，区间不反转');
    eq(normalizeWechatConfig({ send: { typingDraft: { enabled: true, minHoldMs: '700', maxHoldMs: '3000.4' } } }).send.typingDraft,
      { enabled: true, minHoldMs: 700, maxHoldMs: 3000 }, '数字字符串与四舍五入');
    eq(normalizeWechatConfig({ send: { typingDraft: { enabled: true, minHoldMs: 'abc', maxHoldMs: null } } }).send.typingDraft,
      { enabled: true, minHoldMs: 800, maxHoldMs: 15000 }, '脏值回默认');
    eq(Object.keys(normalizeWechatConfig({}).send.typingDraft).sort(), ['enabled', 'maxHoldMs', 'minHoldMs'], '固定形状');
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
    eq(example.wechat.send.typingDraft, { enabled: false, minHoldMs: 800, maxHoldMs: 15000 }, 'config.example.json（生成物）带默认关的新键');
    const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'config-example.template.json'), 'utf8'));
    ok(template.wechat.send.typingDraft && template.wechat.send.typingDraft.enabled === false, '配置模板含 typingDraft 段');
    const schema = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05-schema.js'), 'utf8');
    for (const key of ['wechat.send.typingDraft.enabled', 'wechat.send.typingDraft.minHoldMs', 'wechat.send.typingDraft.maxHoldMs']) {
      ok(schema.includes(key), `UI schema 登记 ${key}`);
    }
    const client = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js'), 'utf8');
    ok(client.includes('wechat.send.typingDraft.enabled') && client.includes('wechat.send.typingDraft.maxHoldMs'), '生成的 client.js 同步了 schema 字段');
  }

  // ── 2. 协议契约（与 Python 共用夹具 typing-draft-cases.json）────────────────
  {
    const cases = readJson('typing-draft-cases.json');
    const base = { kind: 'text', chatId: OWNER, chatType: 'private', clientMsgId: 'cid-typing-0001', text: '真实待发正文' };
    for (const item of cases.accept) {
      const raw = { ...base };
      if ('typingDraft' in item) raw.typingDraft = item.typingDraft;
      const r = validateSendRequest(raw);
      ok(r.ok === true, `fixture accept ${item.id}`);
      eq(r.request.typingDraft ?? null, item.expect, `fixture accept ${item.id} 归一`);
      if (item.expect === null) ok(!Object.prototype.hasOwnProperty.call(r.request, 'typingDraft'), `fixture ${item.id} 不带 typingDraft 键`);
    }
    for (const item of cases.reject) {
      const r = validateSendRequest({ ...base, typingDraft: item.typingDraft });
      ok(r.ok === false && r.code === 'WECHAT_INVALID_SEND_REQUEST', `fixture reject ${item.id}`);
      ok(typeof r.error === 'string' && r.error.length > 0 && typeof r.hint === 'string' && r.hint.length > 0, `fixture reject ${item.id} 带 error/hint`);
    }
    eq([WECHAT_TYPING_DRAFT_MIN_HOLD_MS, WECHAT_TYPING_DRAFT_MAX_HOLD_MS], [200, 15000], 'Node 常量与 Python 同口径');
    const img = validateSendRequest({ kind: 'image', chatId: OWNER, chatType: 'private', clientMsgId: 'cid-typing-0002', filePath: '/managed/a.png', typingDraft: { enabled: true, holdMs: 3200 } });
    ok(img.ok === true && !('typingDraft' in img.request), '媒体请求丢弃 typingDraft（不启用草稿占位）');
    const quote = validateSendRequest({ ...base, clientMsgId: 'cid-typing-0003', quoteMessageId: 'm-1', typingDraft: { enabled: true, holdMs: 3200 } });
    ok(quote.ok === true && !('typingDraft' in quote.request), '引用文字不带 typingDraft');
    const extra = validateSendRequest({ ...base, clientMsgId: 'cid-typing-0004', bogus: 'x', typingDraft: { enabled: true, holdMs: 3200, extra: 1 } });
    eq(extra.request.typingDraft, { enabled: true, holdMs: 3200 }, 'typingDraft 归一为固定两字段');
  }

  // ── 3. helper-client：开关开才带字段；脏值本地拒绝；旧请求体不变 ────────────────
  {
    const env = await makeEnv({}, 'client');
    const client = createWechatHelperClient({ dataRoot: env.dir, timeoutMs: 2000, sendTimeoutMs: 3000 });
    const baseReq = { chatId: OWNER, chatType: 'private', clientMsgId: 'wcm-r29-client-0001', text: '你好呀' };
    // 关闭/省略：请求体不含 typingDraft（旧请求兼容）
    const plain = await client.sendText({ ...baseReq, clientMsgId: 'wcm-r29-client-0002' });
    ok(plain.ok === true && plain.result.ok === true, '不带 typingDraft 的旧请求仍成功');
    ok(!('typingDraft' in env.helper.state.sent.at(-1)), '旧请求 mock 收到时没有 typingDraft 字段');
    // 开启：透传
    const withDraft = await client.sendText({ ...baseReq, typingDraft: { enabled: true, holdMs: 3200 } });
    ok(withDraft.ok === true && withDraft.result.ok === true, '带 typingDraft 成功');
    eq(env.helper.state.sent.at(-1).typingDraft, { enabled: true, holdMs: 3200 }, 'helper 收到 typingDraft {enabled,holdMs}');
    // 显式 enabled:false：不进请求体
    const off = await client.sendText({ ...baseReq, clientMsgId: 'wcm-r29-client-0003', typingDraft: { enabled: false, holdMs: 3200 } });
    ok(off.ok === true && !('typingDraft' in env.helper.state.sent.at(-1)), 'enabled=false 归一为不带字段（退回旧请求）');
    // 脏值：helper-client 本地拒绝，不落到 helper
    const before = env.helper.state.sent.length;
    const bad = await client.sendText({ ...baseReq, clientMsgId: 'wcm-r29-client-0004', typingDraft: { enabled: true, holdMs: 99999 } });
    ok(bad.ok === false && bad.code === 'WECHAT_INVALID_SEND_REQUEST', 'holdMs 越界在 client 本地被拒');
    eq(env.helper.state.sent.length, before, '本地校验失败不会请求 helper');
    // 未知字段仍被丢弃
    const ignored = await client.sendText({ ...baseReq, clientMsgId: 'wcm-r29-client-0005', extraField: 'drop-me' });
    ok(ignored.ok === true && !('typingDraft' in env.helper.state.sent.at(-1)), '未声明字段不进入请求体');
  }

  // ── 4. 开关关闭：发送路径/时序/返回与旧版完全一致（无 typingDraft、firstDelay 照旧）─────
  {
    const env = await makeEnv({}, 'off');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_OFF } }));
    const call = makeCall(service);
    const res = await call('wx_reply', { text: '你好呀朋友们' });
    ok(res.ok === true && res.sent === 1, '关闭时正常发送');
    eq(env.helper.state.sent.length, 1);
    ok(!('typingDraft' in env.helper.state.sent[0]), '关闭时 helper 请求不含 typingDraft');
    eq(sleeps, [800], '关闭时首条仍有统一 pacing 的 firstDelay=800ms（旧时序不变）');
    eq(service.outbox.list()[0].clientMsgId, env.helper.state.sent[0].clientMsgId, 'outbox clientMsgId 幂等键照旧');
    eq(Object.keys(env.helper.state.sent[0]).filter((k) => !['at', 'typingDraft'].includes(k)).sort(),
      ['chatId', 'chatType', 'clientMsgId', 'durationMs', 'filePath', 'kind', 'quoteMessageId', 'text'], '关闭时 helper 收到的记录与旧形状一致（无 typingDraft 键）');
    // 默认配置（未写 typingDraft 键）也保持关闭
    const env2 = await makeEnv({}, 'default-off');
    const { service: svc2, sleeps: sleeps2 } = makeService(env2.dir, makeConfig());
    const call2 = makeCall(svc2);
    const res2 = await call2('wx_reply', { text: '默认配置' });
    ok(res2.ok === true && !('typingDraft' in env2.helper.state.sent[0]), '配置未写 typingDraft → 默认关，不带字段');
    eq(sleeps2, [800], '默认关时首条 firstDelay 照旧');
  }

  // ── 5. 开关打开：首条纯文字带 holdMs（按统一节奏估算），不再叠加 firstDelay ─────────────
  {
    // 5a 统一 pacing：holdMs = 按正文有效字数估算，夹在 [minHoldMs, maxHoldMs]
    const env = await makeEnv({}, 'on-unified');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const text = '你好呀朋友们这是待发的首条正文';
    const res = await call('wx_reply', { text });
    ok(res.ok === true && res.sent === 1, '开启时发送成功');
    const hold = expectedHold(text);
    ok(hold > 1200, '示例正文的节奏估算应大于 gapMin（证明按字数算而不是固定 firstDelay）');
    eq(env.helper.state.sent[0].typingDraft, { enabled: true, holdMs: hold }, '首条纯文字带 typingDraft {enabled:true, holdMs=统一节奏估算值}');
    eq(sleeps, [], '开启草稿占位时不再另睡 firstDelay/条间延迟（不叠加成双倍长等）');
    eq(res.results[0].status, 'sent', '返回结构与旧版一致');
    ok(res.messageIds.length === 1 && res.channel === 'bg-window', '返回 messageIds/channel 不变');

    // 5b 旧 pacing（没有统一配置）：按 send.min/maxIntervalMs + random 算，再夹到 min/maxHoldMs
    const env2 = await makeEnv({}, 'on-legacy');
    const { service: svc2, sleeps: sleeps2 } = makeService(env2.dir,
      makeConfig({ send: { minIntervalMs: 800, maxIntervalMs: 2200, typingDraft: DRAFT_ON } }), { pacing: null });
    const call2 = makeCall(svc2);
    const res2 = await call2('wx_reply', { text: '你好呀' });
    ok(res2.ok === true, '旧 pacing + 开启草稿占位也成功');
    eq(env2.helper.state.sent[0].typingDraft, { enabled: true, holdMs: 1500 }, '旧 pacing：800 + (2200-800)*0.5 = 1500ms');
    eq(sleeps2, [], '开启时不再睡首条延迟');

    // 5c 夹紧：自定义 maxHoldMs=1000 → 长正文被夹到 1000；minHoldMs=12000 → 短正文至少 12000
    const env3 = await makeEnv({}, 'on-clamp');
    const maxCfg = makeConfig({ send: { typingDraft: { enabled: true, minHoldMs: 200, maxHoldMs: 1000 } } });
    const { service: svc3, sleeps: sleeps3 } = makeService(env3.dir, maxCfg, { pacing: PACING });
    const call3 = makeCall(svc3);
    const longText = '这是一段很长的待发正文。'.repeat(8);
    const res3 = await call3('wx_reply', { text: longText });
    ok(res3.ok === true, '长正文发送成功');
    eq(env3.helper.state.sent[0].typingDraft, { enabled: true, holdMs: 1000 }, '超过 maxHoldMs → 夹到 maxHoldMs');
    eq(sleeps3, [], '不叠加 firstDelay');
    const env4 = await makeEnv({}, 'on-floor');
    const floorCfg = makeConfig({ send: { typingDraft: { enabled: true, minHoldMs: 12000, maxHoldMs: 15000 } } });
    const { service: svc4 } = makeService(env4.dir, floorCfg, { pacing: PACING });
    const call4 = makeCall(svc4);
    const res4 = await call4('wx_reply', { text: '短' });
    ok(res4.ok === true, '短正文发送成功');
    eq(env4.helper.state.sent[0].typingDraft, { enabled: true, holdMs: 12000 }, '低于 minHoldMs → 抬到 minHoldMs');
  }

  // ── 6. 分条：只有首条带草稿；条间节奏（发送后 sleep，按下一条前）照旧；媒体/引用不启用 ─────
  {
    const env = await makeEnv({}, 'batch-on');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const res = await call('wx_reply', { bubbles: ['第一条消息', '第二条消息', '第三条消息'] });
    ok(res.ok === true && res.sent === 3, '三条都发出');
    const sent = env.helper.state.sent;
    eq(sent.length, 3);
    ok(sent[0].typingDraft && sent[0].typingDraft.enabled === true, '只有首条带草稿占位');
    ok(!('typingDraft' in sent[1]) && !('typingDraft' in sent[2]), '后续气泡不带草稿占位');
    eq(sleeps.length, 2, '条间仍睡两次（第 1 条后、第 2 条后），没有额外的 firstDelay');
    // 关闭对照：旧节奏 = [firstDelay, 条间延迟1, 条间延迟2]
    const env2 = await makeEnv({}, 'batch-off');
    const { service: svc2, sleeps: sleeps2 } = makeService(env2.dir, makeConfig({ send: { typingDraft: DRAFT_OFF } }), { pacing: PACING });
    const call2 = makeCall(svc2);
    const res2 = await call2('wx_reply', { bubbles: ['第一条消息', '第二条消息', '第三条消息'] });
    ok(res2.ok === true);
    eq(sleeps2.length, 3, '关闭时 3 条 = firstDelay + 两次条间延迟');
    eq(sleeps2[0], 800, '关闭时首条前 firstDelay=800');
    eq(sleeps, sleeps2.slice(1), '开启时条间延迟与旧版逐值一致（只是去掉了首条前的 firstDelay）');
    ok(env2.helper.state.sent.every((s) => !('typingDraft' in s)), '关闭时每条都不带 typingDraft');
  }
  {
    // 带引用：即使开关开也不走草稿占位（firstDelay 照旧）
    const env = await makeEnv({}, 'quote');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const res = await call('wx_reply', { text: '引用回复正文', quoteMessageId: 'wxmsg-fixture-0001' });
    ok(res.ok === true, '引用回复成功');
    ok(!('typingDraft' in env.helper.state.sent[0]), '引用回复不带 typingDraft');
    eq(sleeps, [800], '引用回复保留旧 firstDelay');
  }
  {
    // 媒体（图片）：开关开也不走草稿占位；firstDelay 照旧
    const env = await makeEnv({}, 'media');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const added = service.mediaStore.addImage({ buffer: TINY_PNG, desc: 'R29 测试图' });
    ok(added.ok === true, '测试图片入库');
    const res = await call('wx_send_image', { imageId: added.entry.id });
    ok(res.ok === true && res.sent === 1, '发图成功');
    eq(env.helper.state.sent.at(-1).kind, 'image');
    ok(!('typingDraft' in env.helper.state.sent.at(-1)), '图片发送不带 typingDraft');
    eq(sleeps, [800], '媒体发送保持旧 firstDelay（不启用草稿占位）');
  }

  // ── 7. 失败分类：草稿中断=确定未发终态，不回落不重试；发送后未知=unknown 不重投 ───────────
  {
    const env = await makeEnv({ sendScript: [{ ok: false, code: 'WECHAT_TYPING_DRAFT_INTERRUPTED', channel: 'uia', foregroundTouched: true }] }, 'interrupted');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const res = await call('wx_reply', { text: '不应发送的草稿正文' });
    ok(res.ok === false && res.code === 'WECHAT_TYPING_DRAFT_INTERRUPTED', '草稿被中断 → 透传 WECHAT_TYPING_DRAFT_INTERRUPTED');
    ok(typeof res.error === 'string' && typeof res.hint === 'string' && res.hint.length > 0, '错误带 error/hint');
    eq(res.sent, 0);
    eq(res.retryScheduled, false, '中断不安排重试');
    eq(res.results[0].status, 'failed', '结果是 failed（确定未发），不是 unknown');
    eq(env.helper.state.sent.length, 1, '只调用一次 helper（不回落普通发送/不重试）');
    eq(env.helper.state.sent[0].typingDraft, { enabled: true, holdMs: expectedHold('不应发送的草稿正文') }, '中断那次确实带的是草稿占位请求');
    const out = service.outbox.list().find((e) => e.clientMsgId === env.helper.state.sent[0].clientMsgId);
    eq(out.status, 'failed', 'outbox 记为 failed（不是 sent/unknown）');
    eq(out.attempts, 1, '只尝试 1 次');
    eq(sleeps, [], '不叠加延迟');
    // 关闭开关对照：同样脚本返回 INTERRUPTED 但请求不带 typingDraft → 仍是明确失败非 unknown
    const envOff = await makeEnv({ sendScript: [{ ok: false, code: 'WECHAT_TYPING_DRAFT_INTERRUPTED', channel: 'uia', foregroundTouched: true }] }, 'interrupted-off');
    const { service: svcOff } = makeService(envOff.dir, makeConfig({ send: { typingDraft: DRAFT_OFF } }), { pacing: PACING });
    const resOff = await makeCall(svcOff)('wx_reply', { text: '不该带草稿' });
    ok(resOff.ok === false && resOff.code === 'WECHAT_TYPING_DRAFT_INTERRUPTED' && !('typingDraft' in envOff.helper.state.sent[0]), '关闭时不带字段；若助手仍回该码按明确失败处理');
  }
  {
    const env = await makeEnv({ sendScript: [{ ok: false, code: 'WECHAT_SEND_UNKNOWN', error: '结果未确认', hint: '只读对账', channel: 'uia', foregroundTouched: true }] }, 'unknown');
    const { service } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const res = await call('wx_reply', { text: '回车后读不到库的正文' });
    ok(res.ok === false && res.code === 'WECHAT_SEND_UNKNOWN', '回车后未知 → WECHAT_SEND_UNKNOWN');
    eq(res.results[0].status, 'unknown');
    eq(res.retryScheduled, false, 'unknown 不自动重试');
    eq(env.helper.state.sent.length, 1, '只向 helper 发一次：不重投、不回落普通发送');
    eq(env.helper.state.sent[0].typingDraft, { enabled: true, holdMs: expectedHold('回车后读不到库的正文') });
    const out = service.outbox.list().find((e) => e.clientMsgId === env.helper.state.sent[0].clientMsgId);
    eq(out.status, 'unknown');
    eq(out.attempts, 1);
  }
  {
    // 不支持 typingDraft 的旧/严格 helper：4xx 明确拒绝（未派发、未被幂等表记住）→ 同一 clientMsgId 普通发送一次
    const env = await makeEnv({ rejectTypingDraft: true }, 'reject-4xx');
    const { service, sleeps } = makeService(env.dir, makeConfig({ send: { typingDraft: DRAFT_ON } }), { pacing: PACING });
    const call = makeCall(service);
    const res = await call('wx_reply', { text: '旧助手也能发出的正文' });
    ok(res.ok === true && res.sent === 1, 'helper 不支持 typingDraft（4xx）→ 安全回退普通发送成功');
    eq(env.helper.state.sent.length, 1, '只真正发送 1 次');
    ok(!('typingDraft' in env.helper.state.sent[0]), '回退请求不带 typingDraft');
    eq(env.helper.state.sent[0].text, '旧助手也能发出的正文', '回退仍是同一正文');
    eq(sleeps, [], '开启草稿被拒后直接普通发送，不再补 firstDelay');
    // 关闭开关时 strict helper 直接成功（根本没有 typingDraft 字段）
    const env2 = await makeEnv({ rejectTypingDraft: true }, 'reject-off');
    const { service: svc2, sleeps: sleeps2 } = makeService(env2.dir, makeConfig({ send: { typingDraft: DRAFT_OFF } }), { pacing: PACING });
    const res2 = await makeCall(svc2)('wx_reply', { text: '关闭开关的旧请求' });
    ok(res2.ok === true && !('typingDraft' in env2.helper.state.sent[0]), '关闭时 strict helper 正常收旧请求');
    eq(sleeps2, [800]);
  }
  {
    // helper 返回超时/不确定（helper-client 层）→ unknown，不回落、不重投
    const calls = [];
    let now = 5_000_000;
    const stub = {
      async health() { return { ok: true, health: { loggedIn: true, account: { id: ACCOUNT } } }; },
      async sendText(req) {
        calls.push(JSON.parse(JSON.stringify(req)));
        return { ok: false, code: 'WECHAT_TIMEOUT', error: 'timeout', hint: 'h', dispatched: false, uncertain: true };
      },
      async sendMedia() { throw new Error('not used'); },
    };
    const dir = tempDir('timeout-stub');
    const service = createWechatToolService({
      dataRoot: dir, getWechatConfig: () => makeConfig({ send: { typingDraft: DRAFT_ON } }),
      now: () => now, sleep: async () => {}, random: R05, helper: stub, getPacingConfig: () => PACING,
    });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const res = await service.callTool({ name: 'wx_reply', token, args: { text: '超时不能重投的正文' } });
    ok(res.ok === false && res.code === 'WECHAT_SEND_UNKNOWN', 'typingDraft 请求超时/不确定 → WECHAT_SEND_UNKNOWN');
    eq(calls.length, 1, '超时/不确定绝不回退普通发送或重投');
    eq(calls[0].typingDraft, { enabled: true, holdMs: expectedHold('超时不能重投的正文') });
    const out = service.outbox.list().find((e) => e.clientMsgId === calls[0].clientMsgId);
    eq(out.status, 'unknown');
  }

  // ── 8. outbox 重试：首次 queued 才带草稿；retry_wait 重试沿用旧路径（不带 typingDraft、不加首条延迟）──
  {
    const calls = [];
    let n = 0;
    const stub = {
      async health() { return { ok: true, health: { loggedIn: true, account: { id: ACCOUNT } } }; },
      async sendText(req) {
        calls.push(JSON.parse(JSON.stringify(req)));
        n += 1;
        if (n === 1) return { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '未启动', hint: '稍后', dispatched: false, uncertain: false };
        return { ok: true, result: { ok: true, messageId: 'm-ok-1', messageIds: ['m-ok-1'], channel: 'uia', foregroundTouched: true, deduplicated: false }, dispatched: true };
      },
      async sendMedia() { throw new Error('not used'); },
    };
    let now = 7_000_000;
    const dir = tempDir('outbox-retry');
    const sleeps = [];
    const service = createWechatToolService({
      dataRoot: dir, getWechatConfig: () => makeConfig({ send: { typingDraft: DRAFT_ON, retryBaseMs: 100 } }),
      now: () => now, sleep: async (ms) => { sleeps.push(ms); }, random: R05, helper: stub, getPacingConfig: () => PACING,
    });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const first = await service.callTool({ name: 'wx_reply', token, args: { text: '离线后自动重试的正文' } });
    ok(first.ok === false && first.retryScheduled === true, 'HELPER_NOT_RUNNING（确定未发）→ 按旧规则安排重试');
    eq(calls.length, 1);
    eq(calls[0].typingDraft, { enabled: true, holdMs: expectedHold('离线后自动重试的正文') }, '首次尝试带草稿占位');
    eq(sleeps, [], '首次草稿占位不叠加 firstDelay');
    now += 500;
    const processed = await service.processWechatOutbox();
    ok(processed.ok === true && processed.sent === 1, '到期的 outbox 重试成功发出 1 条');
    eq(calls.length, 2, '只重试 1 次，clientMsgId 不变');
    eq(calls[1].clientMsgId, calls[0].clientMsgId, '重试复用同一 clientMsgId（幂等）');
    ok(!('typingDraft' in calls[1]), 'outbox 重试沿用旧路径：不带 typingDraft（不会重放草稿占位）');
    eq(calls[1].text, '离线后自动重试的正文');
    eq(sleeps, [], '重试不加 firstDelay（与旧行为一致）');
    const entry = service.outbox.list().find((e) => e.clientMsgId === calls[0].clientMsgId);
    eq(entry.status, 'sent');
  }

  // ── 9. 静态：开关/字段/错误码都确实接在发送链上（防回归）─────────────────────────
  {
    const svcSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'wechat', 'tool-service.js'), 'utf8');
    const clientSrc = fs.readFileSync(path.join(ROOT, 'src', 'wechat', 'helper-client.js'), 'utf8');
    const protoSrc = fs.readFileSync(path.join(ROOT, 'src', 'wechat', 'protocol.js'), 'utf8');
    const cfgSrc = fs.readFileSync(path.join(ROOT, 'src', 'wechat', 'config.js'), 'utf8');
    ok(cfgSrc.includes("'typingDraft'") && cfgSrc.includes("'enabled': false"), 'config.js 有默认关的 typingDraft 块');
    ok(protoSrc.includes('WECHAT_TYPING_DRAFT_INTERRUPTED') && protoSrc.includes('typingDraft.holdMs 必须是'), 'protocol.js 登记错误码与 holdMs 校验');
    ok(clientSrc.includes('...(req.typingDraft ? { typingDraft: req.typingDraft } : {})'), 'helper-client 仅在存在 typingDraft 时传字段');
    ok(svcSrc.includes('function typingDraftFor') && svcSrc.includes('typingDraftFor(snapshot, outbox.payloadFor(snapshot.clientMsgId), cfg.send)'), 'tool-service 计算并按条传 typingDraft');
    ok(svcSrc.includes('if (!typingDraft) {') && svcSrc.includes('await sleep(firstDelay)'), '仅在没有草稿占位时才睡 firstDelay（不叠加）');
    ok(svcSrc.includes('delete plainRequest.typingDraft') && svcSrc.includes("Number(sendRes.status) >= 400 && Number(sendRes.status) < 500"), '4xx 明确拒绝才安全回退普通发送（一次）');
    ok(svcSrc.includes("WECHAT_TYPING_DRAFT_INTERRUPTED: ['草稿占位被中断"), 'tool-service 有 WECHAT_TYPING_DRAFT_INTERRUPTED 的默认错误文案');
  }
} finally {
  for (const h of helpers) {
    try { await h.stop(); } catch { /* best effort */ }
  }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

console.log(`✓ test-wechat-typing-draft：${checks} 项断言通过`);
