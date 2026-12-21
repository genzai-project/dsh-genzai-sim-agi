// @domain config-security,bridge
// 微信契约共用夹具（P73-S1 R2）：所有样例必须是合法 JSON、带自解释结构、覆盖约定场景；
// S3 的 Python 与 S4/S5/S6 的 Node 读同一组文件，任何字段漂移先在这里红。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES, isValidClientMsgId, normalizeInboundMessage, validateSendRequest, normalizeSendResult,
  normalizeHelperHealth, normalizeErrorResponse,
} from '../src/wechat/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(FIXTURES, rel), 'utf8'));
const listJson = (dir) => fs.readdirSync(path.join(FIXTURES, dir)).filter((name) => name.endsWith('.json')).sort()
  .map((name) => ({ rel: `${dir}/${name}`, data: read(`${dir}/${name}`) }));
const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.json')) out.push(full);
  }
  return out;
};
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };

// ── 目录与 JSON 可解析 ─────────────────────────────────────────────────────
{
  const jsonFiles = walk(FIXTURES);
  ok(jsonFiles.length >= 29, `夹具 JSON 文件数合理（实际 ${jsonFiles.length}）`);
  for (const file of jsonFiles) {
    let parsed;
    checks += 1;
    assert.doesNotThrow(() => { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }, `非法 JSON：${path.relative(ROOT, file)}`);
    ok(parsed !== null && typeof parsed === 'object', `夹具顶层应为对象/数组：${path.relative(ROOT, file)}`);
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(FIXTURES, file).replace(/\\/g, '/');
    if (/^(inbound|health|send-request|send-result|error)\//.test(rel)) {
      const wxids = text.match(/wxid_[A-Za-z0-9_]+/g) || [];
      ok(wxids.every((id) => id.toLowerCase().includes('fixture')),
        `线格式夹具 id 应带 fixture 标记、不混入真实/疑似真实 wxid：${rel}`);
    }
    ok(!/(sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{10,})/.test(text), `夹具不含疑似密钥：${path.relative(ROOT, file)}`);
  }
  for (const rel of ['README.md', 'health/ok-logged-in.json', 'inbound/private-text.json', 'inbound/group-at.json',
    'inbound/group-name.json', 'inbound/group-quote.json', 'inbound/group-plain.json', 'inbound/private-rich.json',
    'send-request/text.json', 'send-request/text-quote.json', 'send-request/image.json', 'send-request/sticker.json',
    'send-request/voice.json', 'send-result/ok-bg-window.json', 'send-result/ok-clipboard-multiple.json',
    'send-result/fail-send-unknown.json', 'error/helper-not-running.json', 'error/rate-limited.json',
    'policy-cases.json', 'split-cases.json', 'limits-cases.json', 'config-cases.json']) {
    ok(fs.existsSync(path.join(FIXTURES, rel)), `必需夹具存在：${rel}`);
  }
}

// ── 协议线格式样例 ─────────────────────────────────────────────────────────
{
  const health = normalizeHelperHealth(read('health/ok-logged-in.json'));
  ok(health.ok === true && health.health.wechatVersion === '4.2.0.53' && health.health.loggedIn === true,
    'health 样例：4.2.0.53 + 已登录');
  const inbound = listJson('inbound');
  const chatTypes = new Set();
  for (const { rel, data } of inbound) {
    const r = normalizeInboundMessage(data);
    ok(r.ok === true, `${rel} 通过 normalizeInboundMessage`);
    chatTypes.add(r.message.chatType);
  }
  eq([...chatTypes].sort(), ['group', 'private'], '入站样例覆盖私聊与群聊');
  const requests = listJson('send-request');
  const kinds = new Set();
  for (const { rel, data } of requests) {
    const r = validateSendRequest(data);
    ok(r.ok === true, `${rel} 通过 validateSendRequest`);
    kinds.add(r.request.kind);
    ok(isValidClientMsgId(r.request.clientMsgId), `${rel} clientMsgId 合法`);
    if (r.request.filePath) ok(r.request.filePath.includes('genzai-fixture'), `${rel} 使用虚构路径（不是本机真实文件）`);
    if (r.request.kind === 'text') ok(typeof r.request.text === 'string' && r.request.text.length > 0, `${rel} 文字非空`);
  }
  eq([...kinds].sort(), ['image', 'sticker', 'text', 'voice'], '发送请求样例覆盖 text/image/sticker/voice');
  const results = listJson('send-result');
  const outcome = new Set();
  for (const { rel, data } of results) {
    const r = normalizeSendResult(data);
    ok(r.ok === true, `${rel} 通过 normalizeSendResult`);
    outcome.add(r.result.ok ? 'ok' : 'fail');
    if (!r.result.ok) ok(ERROR_CODES[r.result.code] === r.result.code, `${rel} 失败码在 ERROR_CODES 清单`);
  }
  eq([...outcome].sort(), ['fail', 'ok'], '发送结果样例覆盖成功/失败');
  const errors = listJson('error');
  const codes = new Set();
  for (const { rel, data } of errors) {
    const r = normalizeErrorResponse(data);
    ok(r.ok === true, `${rel} 通过 normalizeErrorResponse`);
    ok(ERROR_CODES[r.error.code] === r.error.code, `${rel} 错误码在 ERROR_CODES 清单`);
    codes.add(r.error.code);
  }
  for (const required of ['WECHAT_HELPER_NOT_RUNNING', 'WECHAT_NOT_LOGGED_IN', 'WECHAT_VERSION_UNSUPPORTED',
    'WECHAT_WINDOW_NOT_FOUND', 'WECHAT_ACCOUNT_GUARD_REJECTED', 'WECHAT_FOREGROUND_DENIED',
    'WECHAT_SEND_UNKNOWN', 'WECHAT_RATE_LIMITED']) {
    ok(codes.has(required), `错误响应样例覆盖 ${required}`);
  }
}

// ── 策略用例结构与覆盖 ─────────────────────────────────────────────────────
{
  const fx = read('policy-cases.json');
  ok(fx.version === 1 && fx.configs && Array.isArray(fx.cases), 'policy-cases 结构');
  const ids = new Set();
  const reasons = new Set();
  for (const c of fx.cases) {
    ok(typeof c.id === 'string' && c.id.length > 0 && !ids.has(c.id), `policy-case id 非空且唯一：${c.id}`);
    ids.add(c.id);
    ok(Object.prototype.hasOwnProperty.call(fx.configs, c.config), `${c.id} config 引用存在`);
    ok(c.message && typeof c.message.chatType === 'string' && typeof c.message.chatId === 'string', `${c.id} 带 message`);
    ok(c.options && typeof c.options.now === 'number' && typeof c.options.rngValue === 'number'
      && c.options.rngValue >= 0 && c.options.rngValue < 1, `${c.id} 带可复现的 now/rngValue`);
    ok(c.expect && typeof c.expect.wake === 'boolean' && typeof c.expect.reason === 'string', `${c.id} 带 expect.wake/reason`);
    ok(c.options.state === undefined || (typeof c.options.state === 'object' && c.options.state !== null), `${c.id} state 为对象`);
    reasons.add(c.expect.reason);
  }
  for (const need of ['admin', 'denied', 'not_whitelisted', 'private_whitelisted', 'mention_at', 'mention_name',
    'mention_quote', 'free_chat_disabled', 'free_chat_missed', 'free_chat', 'free_chat_cooldown',
    'free_chat_rate_limited', 'group_open']) {
    ok(reasons.has(need), `policy-cases 覆盖原因码 ${need}`);
  }
  ok(fx.cases.some((c) => c.expect.reason === 'denied' && c.message.chatType === 'private'), '覆盖「黑名单压过管理员私聊」');
  ok(fx.cases.some((c) => c.expect.reason === 'admin' && c.message.chatType === 'private'), '覆盖「管理员私聊通过」');
  ok(fx.cases.some((c) => c.expect.reason === 'free_chat' && c.expectState), '覆盖「自由插话命中并写 state」');
  ok(fx.cases.some((c) => c.expect.reason === 'free_chat_cooldown' && c.expect.retryAfterMs > 0), '覆盖「自由插话冷却」');
  ok(fx.cases.some((c) => c.expect.reason === 'free_chat_rate_limited' && c.expect.retryAfterMs > 0), '覆盖「自由插话每分钟上限」');
  // 所有 configs 都能被普通 JSON 对象承载（无 undefined/函数），S3 Python 可直接读
  ok(JSON.stringify(fx).length > 0 && !JSON.stringify(fx).includes('undefined'), 'policy-cases 是纯 JSON 数据');
}

// ── 分条 / 限频 / 配置用例结构与覆盖 ───────────────────────────────────────
{
  const sp = read('split-cases.json');
  const ids = new Set();
  const errCodes = new Set();
  for (const c of sp.cases) {
    ok(typeof c.id === 'string' && c.id.length > 0 && !ids.has(c.id), `split-case id 唯一：${c.id}`);
    ids.add(c.id);
    ok(Object.prototype.hasOwnProperty.call(c, 'input'), `${c.id} 带 input`);
    ok(c.expect && typeof c.expect.ok === 'boolean', `${c.id} 带 expect.ok`);
    if (c.expect.ok) ok(c.expect.source === 'explicit' || c.expect.source === 'auto', `${c.id} 成功样例标明 source`);
    else { ok(typeof c.expect.code === 'string', `${c.id} 失败样例带 code`); errCodes.add(c.expect.code); }
  }
  for (const need of ['WECHAT_EMPTY_REPLY', 'WECHAT_TOO_MANY_BUBBLES', 'WECHAT_BUBBLE_TOO_LONG',
    'WECHAT_INVALID_BUBBLES', 'WECHAT_INVALID_REPLY', 'WECHAT_INVALID_SPLIT_OPTIONS']) {
    ok(errCodes.has(need), `split-cases 覆盖错误码 ${need}`);
  }
  ok(sp.cases.some((c) => c.expect.ok && c.expect.source === 'explicit'), '覆盖显式 bubbles[] 优先');
  ok(sp.cases.some((c) => c.expect.ok && c.expect.source === 'auto' && c.preserveUrls && c.preserveUrls.length), '覆盖自动拆分且 URL 不拆坏');
  ok(sp.cases.some((c) => c.expect.ok && c.checkJoin), '覆盖不丢字校验（checkJoin）');
  ok(sp.cases.some((c) => c.input && typeof c.input === 'object' && Array.isArray(c.input.bubbles) && c.input.bubbles.length > 4) ||
    sp.cases.some((c) => c.expect.code === 'WECHAT_TOO_MANY_BUBBLES'), '覆盖多条超上限');

  const lm = read('limits-cases.json');
  ok(lm.now === 1800000000000 && lm.sliding.length && lm.cooldown.length && lm.sendRate.length && lm.daily.length,
    'limits-cases 四个分区齐全');
  ok(lm.sliding.some((c) => c.expect.allowed) && lm.sliding.some((c) => !c.expect.allowed), 'sliding 覆盖允许/拒绝');
  ok(lm.cooldown.some((c) => c.expect.allowed) && lm.cooldown.some((c) => !c.expect.allowed), 'cooldown 覆盖允许/拒绝');
  ok(lm.sendRate.some((c) => c.expect.scope === 'per-chat') && lm.sendRate.some((c) => c.expect.scope === 'global'),
    'sendRate 覆盖每会话与全局超限');
  ok(lm.daily.some((c) => c.expect.allowed) && lm.daily.some((c) => !c.expect.allowed), 'daily 覆盖允许/拒绝');
  ok(lm.daily.every((c) => c.expect.retryAfterMs !== 'until-next-local-day' || c.expect.allowed === false),
    'daily 的 until-next-local-day 只出现在拒绝样例');

  const cf = read('config-cases.json');
  const cids = new Set();
  for (const c of cf.cases) {
    ok(typeof c.id === 'string' && c.id.length > 0 && !cids.has(c.id), `config-case id 唯一：${c.id}`);
    cids.add(c.id);
    ok(Object.prototype.hasOwnProperty.call(c, 'input'), `${c.id} 带 input`);
    ok(c.expectDefaults === true || (c.expectSubset && typeof c.expectSubset === 'object'), `${c.id} 带 expectDefaults 或 expectSubset`);
  }
  ok(cf.cases.some((c) => c.expectDefaults), 'config-cases 覆盖缺省回默认');
  ok(cf.cases.some((c) => c.id === 'dirty-lists-and-names') && cf.cases.some((c) => c.id === 'dirty-types-fallback-and-out-of-range-clamp'),
    'config-cases 覆盖脏值与越界');
  ok(cf.cases.some((c) => c.id === 'unknown-keys-dropped'), 'config-cases 覆盖未知键丢弃');
}

console.log(`✅ test-wechat-contract-fixtures 通过（${checks} 项断言）`);
