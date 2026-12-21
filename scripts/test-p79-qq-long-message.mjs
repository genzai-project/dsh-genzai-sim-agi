#!/usr/bin/env node
// @domain qq,bridge
/**
 * P79-S5：QQ 长消息分段接线回归。
 *
 * 现象：`splitLongSegment` 只有测试、没有运行时调用者；QQ 上一条超长回复会被平台截断或直接报错。
 * 修法：`sendToQQ` 的文本路径先按 `MAX_TEXT = 1500` 拆（标点优先 / URL 不拆断 / 代理对不切断），
 *       只有拆出 >1 段才走 `sendLongText`：顺序发、reply/at 只挂首段、失败即停并报「已发 k/n 段」、
 *       不把整条原文塞进 outbox（短消息 outbox 行为完全不变）。
 *
 * 本测试**不联网、不发真消息**：直接 `createSendChain` 注入 fake deps（bot / fetch / outbox 目录都在临时目录），
 * 断言的是「真正交给 botClient 的消息体」，不是 mock 掉的 sendToQQ。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSendChain } from '../src/bridge/send-chain.js';
import { splitLongSegment } from '../src/bridge/split-long-segment.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SEND_CHAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'send-chain.js'), 'utf8');
const MAX_TEXT = 1500;

let checks = 0;
function ok(value, message) {
  assert.ok(value, message);
  checks += 1;
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  checks += 1;
}

/** 记录型 fake bot：每条「消息体」原样收下（text 段 / 段数组）。 */
function makeBot() {
  const sent = [];
  const bot = {
    sent,
    async sendGroupMessage(id, message) { sent.push({ kind: 'group', id: String(id), message }); },
    async sendPrivateMessage(id, message) { sent.push({ kind: 'private', id: String(id), message }); },
  };
  return bot;
}

/** 构造一个只含发送路径所需依赖的 sendChain（其余依赖是惰性的 fake）。 */
function makeChain({ bot = makeBot(), cfg = {} } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p79-longmsg-'));
  const events = { success: 0, failure: 0, activities: [], logs: [], fetches: 0, fish: [] };
  const chain = createSendChain({
    cfg: { sendDelayMs: 0, ownerQQ: 123, ...cfg },
    log: (...args) => events.logs.push(args.map(String).join(' ')),
    appendActivity: (line) => events.activities.push(String(line)),
    SENSITIVE_RE: /__p79_never_match__/,
    SECRET_TOKEN_RE: /__p79_never_token__/,
    knownAgentTokens: ['p79-secret-token'],
    channels: new Map(),
    getState: () => ({ sessions: {} }),
    getBot: () => bot,
    getPrimaryUin: () => '',
    getChannelBlockedCode: () => null,
    getSelfUserId: () => '',
    getStickerEntries: () => [],
    setStickerEntries: () => {},
    voiceLastSpeaker: new Map(),
    voiceOwnerAt: new Map(),
    getSocialV2State: () => ({}),
    saveSocialV2State: () => {},
    readRoleState: () => ({ mode: 'normal' }),
    sessionPolicy: () => 'p79-policy',
    isSessionAllowedInCurrentMode: () => true,
    recordFishWindow: (key, who, self, extra) => events.fish.push({ key, who, self, extra }),
    recordSelfMemoryEvent: () => {},
    onSendSuccess: () => { events.success += 1; },
    onSendFailure: () => { events.failure += 1; },
    sleep: async () => {},
    withTimeout: (promise) => promise,
    randInt: (min) => min,
    // 与 @snowluma/sdk 的 text() 同形：一个 text 段。
    text: (value) => ({ type: 'text', data: { text: value } }),
    // 任何真实网络访问都算测试失败（发送路径不应走 fetch）。
    fetch: async () => { events.fetches += 1; throw new Error('P79 测试不应联网'); },
    safeFetchBuffer: async () => { throw new Error('P79 测试不应下载'); },
    processAudioVolume: async () => {},
    cleanupTemp: () => {},
    MAX_MEDIA_BYTES: 1,
    SEND_TIMEOUT_MS: 5000,
    readConfigObject: () => ({}),
    CONFIG_FILE: path.join(stateDir, 'config.json'),
    ROOT: stateDir,
    STATE_DIR: stateDir,
    syncStickerLibrary: () => {},
    saveStickerStoreSafe: () => {},
  });
  return { chain, bot, events, stateDir, cleanup: () => fs.rmSync(stateDir, { recursive: true, force: true }) };
}

/** 消息体 → 文本（text 段或段数组都行）。 */
function bodyText(message) {
  if (Array.isArray(message)) {
    const textSeg = message.filter((seg) => seg?.type === 'text').pop();
    return String(textSeg?.data?.text ?? '');
  }
  return String(message?.data?.text ?? '');
}
function bodyTypes(message) {
  return Array.isArray(message) ? message.map((seg) => seg.type) : [message?.type];
}

// ── 0. 接线事实：常量在 send-chain 里、实现仍在纯模块 ───────────────────────
{
  ok(/const MAX_TEXT = 1500;/.test(SEND_CHAIN_SRC), 'send-chain.js 有 `const MAX_TEXT = 1500;`（QQ 单条安全长度）');
  ok(/splitLongSegment\(safeMsg, MAX_TEXT\)/.test(SEND_CHAIN_SRC), 'sendToQQ 文本路径按 MAX_TEXT 调用 splitLongSegment');
  ok(!/export\s+(?:async\s+)?function\s+splitLongSegment/.test(SEND_CHAIN_SRC),
    'splitLongSegment 的实现仍在 ./split-long-segment.js，send-chain 不重新定义（也不导出）');
  ok(!/MAX_TEXT/.test(fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'channels.js'), 'utf8')),
    '没有把阈值塞进通道配置（不新增 UI/config 配置项）');
}

// ── 1. 短文本：1 段、内容原样、单条 text 段（零行为变化）───────────────────
{
  const h = makeChain();
  try {
    await h.chain.sendToQQ('group:456', '你好呀');
    eq(h.bot.sent.length, 1, '短文本只发 1 条');
    eq(bodyText(h.bot.sent[0].message), '你好呀', '短文本内容原样');
    eq(bodyTypes(h.bot.sent[0].message), ['text'], '短文本仍是单个 text 段（不是段数组）');
    ok(h.events.fetches === 0, '短文本不走 fetch');
  } finally { h.cleanup(); }
}

// ── 2. 恰好阈值 / 阈值以内：不拆 ──────────────────────────────────────────
{
  const h = makeChain();
  try {
    const exact = '甲'.repeat(MAX_TEXT);
    await h.chain.sendToQQ('group:456', exact);
    eq(h.bot.sent.length, 1, `恰好 ${MAX_TEXT} 字不拆`);
    eq(bodyText(h.bot.sent[0].message), exact, `恰好 ${MAX_TEXT} 字原样发出`);
    const under = '乙'.repeat(MAX_TEXT - 4) + '\n尾巴';
    h.bot.sent.length = 0;
    await h.chain.sendToQQ('group:456', under);
    eq(h.bot.sent.length, 1, '阈值内仍单条');
    eq(bodyText(h.bot.sent[0].message), under, '换行也原样保留');
  } finally { h.cleanup(); }
}

// ── 3. 超长纯文本：硬拆多段、顺序正确、内容无损、每段不超阈值 ───────────────
{
  const h = makeChain();
  try {
    const long = '甲'.repeat(4000);
    await h.chain.sendToQQ('group:456', long);
    eq(h.bot.sent.length, 3, '4000 字硬拆成 3 段（1500/1500/1000）');
    const parts = h.bot.sent.map((row) => bodyText(row.message));
    eq(parts.map((part) => part.length), [1500, 1500, 1000], '每段长度按阈值切');
    eq(parts.join(''), long, '顺序拼接后与原文完全一致（不丢内容）');
    eq(h.bot.sent.map((row) => row.id), ['456', '456', '456'], '三段都发到同一会话');
    eq(h.bot.sent.map((row) => row.kind), ['group', 'group', 'group'], '群会话走 sendGroupMessage');
    eq(h.chain.outbox.stats().count, 0, '长消息成功后 outbox 里没有残留');
  } finally { h.cleanup(); }
}

// ── 4. 标点优先：按「，」切开，不把句子拦腰砍断 ───────────────────────────
{
  const h = makeChain();
  try {
    const sentence = '甲'.repeat(800) + '，';
    const long = sentence.repeat(3);
    await h.chain.sendToQQ('group:456', long);
    const parts = h.bot.sent.map((row) => bodyText(row.message));
    eq(parts.length, 3, '按标点切出的三段');
    ok(parts.every((part) => part.endsWith('，')), '每段都收在标点处（没有把 800 字句子砍一半）');
    eq(parts.join(''), long, '标点分段后内容无损');
  } finally { h.cleanup(); }
}

// ── 5. URL 不被拆断（P1 曾静默丢 URL）────────────────────────────────────
{
  const h = makeChain();
  try {
    const url = 'https://example.com/p79/' + 'a'.repeat(200);
    // 前缀必须给足：splitLongSegment 先按「URL 换成占位符后」的长度判超长，短前缀 + 长 URL 会回落单段。
    const long = '甲'.repeat(1600) + ' ' + url;
    const parts = splitLongSegment(long, MAX_TEXT);
    ok(parts.length > 1, '含长 URL 的超长文本会拆段');
    eq(parts.join(''), long, 'URL 分段后全文无损');
    ok(parts.some((part) => part.includes(url)), '完整 URL 落在同一段里');
    ok(parts.every((part) => !/https?:\/\/[^\s]*$/.test(part) || part.includes(url)),
      '没有以半截 URL 结尾的段');
    ok(parts.every((part) => !part.includes('\u0000') && !/URL\d/.test(part)), '占位符不外泄（无 NUL / URL0）');
    await h.chain.sendToQQ('group:456', long);
    const sent = h.bot.sent.map((row) => bodyText(row.message));
    eq(sent.length, parts.length, '发送段数与 splitLongSegment 一致');
    ok(sent.some((part) => part.includes(url)), '真实发送里 URL 也完整');
  } finally { h.cleanup(); }
}

// ── 6. reply / at 只在首段；CQ 转义每段都做 ──────────────────────────────
{
  const h = makeChain();
  try {
    // CQ 码放在「不会被硬切点劈开」的位置：1400 字 + 标点 + CQ 尾巴 + 标点 + 200 字。
    const long = '甲'.repeat(1400) + '，' + '[CQ:at,qq=1]' + '，' + '乙'.repeat(200);
    await h.chain.sendToQQ('group:456', long, { replyToMessageId: ' -987654 ', atUserId: '10001' });
    const rows = h.bot.sent;
    eq(rows.length, 2, '1400 字 + CQ 尾巴 + 200 字拆成 2 段');
    eq(bodyTypes(rows[0].message), ['reply', 'at', 'text'], '首段 = 引用 + 艾特 + 正文');
    eq(rows[0].message[0].data.id, '-987654', '回复 id 去掉空白后挂首段（负数 id 合法）');
    eq(rows[0].message[1].data.qq, '10001', '艾特只挂首段');
    for (const row of rows.slice(1)) eq(bodyTypes(row.message), ['text'], '后续段只有正文，不带 reply/at');
    ok(rows.every((row) => !bodyText(row.message).includes('[CQ:')), '每段都把 [CQ: 转义成全角冒号');
    ok(bodyText(rows[0].message).includes('[CQ：at,qq=1]'), '首段里的 CQ 尾巴正确转义（且只转义一次）');
    ok(bodyText(rows[0].message).includes('甲'.repeat(1400) + '，'), '首段从原文开头开始，不丢字');

    // 非法参数：还没发任何一条就失败（不产生半截消息）。
    h.bot.sent.length = 0;
    await assert.rejects(
      () => h.chain.sendToQQ('group:456', long, { atUserId: 'all' }),
      /atUserId 必须是正整数 QQ 号/,
    );
    eq(h.bot.sent.length, 0, 'at=all 时一条都不发');
    await assert.rejects(
      () => h.chain.sendToQQ('group:456', long, { replyToMessageId: '0' }),
      /replyToMessageId 必须是非零整数/,
    );
    eq(h.bot.sent.length, 0, 'reply id=0 时一条都不发');
  } finally { h.cleanup(); }
}

// ── 7. 第 N 段失败：停发后续段，错误带「已发 k/n 段」，不塞 outbox ─────────
{
  const h = makeChain();
  const attempts = [];
  h.bot.sendGroupMessage = async (id, message) => {
    attempts.push(bodyText(message));
    if (attempts.length === 2) throw new Error('ECONNRESET fixture');
    h.bot.sent.push({ kind: 'group', id: String(id), message });
  };
  try {
    const long = '丙'.repeat(4200);
    await assert.rejects(
      () => h.chain.sendToQQ('group:456', long),
      (error) => {
        ok(/已发 1\/3 段/.test(String(error.message)), `失败错误里要写「已发 1/3 段」（实际：${error.message}）`);
        ok(error.sent === 1, '错误对象带已发段数 sent=1');
        ok(error.total === 3, '错误对象带总段数 total=3');
        ok(error.cause instanceof Error && /ECONNRESET/.test(error.cause.message), '保留底层错误为 cause');
        return true;
      },
    );
    eq(attempts.length, 2, '第 2 段失败后不再尝试第 3 段（失败即停）');
    eq(h.chain.outbox.stats().count, 0, '长消息失败不把整条原文塞进 outbox（避免重连后重复发）');
    eq(h.chain.lastSendSucceeded('group:456'), false, '失败后 lastSendSucceeded 为 false');
  } finally { h.cleanup(); }
}

// ── 8. 短消息 outbox 行为不变：连接类失败仍暂存 1 条并 resolve ─────────────
{
  const h = makeChain();
  h.bot.sendGroupMessage = async () => { throw new Error('ECONNREFUSED fixture'); };
  try {
    await h.chain.sendToQQ('group:456', '短消息');
    eq(h.chain.outbox.stats().count, 1, '短消息连接失败仍进 outbox（原行为）');
    eq(h.chain.lastSendSucceeded('group:456'), false, '短消息失败后 lastSendSucceeded 为 false');
    ok(h.events.failure === 1, 'onSendFailure 被调用一次');
  } finally { h.cleanup(); }
}

// ── 9. 会话令牌：首段之前就被脱敏（每段都不外泄）──────────────────────────
{
  const h = makeChain();
  try {
    const long = '丁'.repeat(1600) + ' p79-secret-token';
    await h.chain.sendToQQ('group:456', long);
    ok(h.bot.sent.length >= 2, '带令牌的长文本也分段');
    ok(h.bot.sent.every((row) => !bodyText(row.message).includes('p79-secret-token')),
      '已知会话令牌不会出现在任何一段');
  } finally { h.cleanup(); }
}

// ── 10. 私聊同样分段 ────────────────────────────────────────────────────
{
  const h = makeChain();
  try {
    await h.chain.sendToQQ('private:123', '戊'.repeat(1600));
    eq(h.bot.sent.length, 2, '私聊超长也分段');
    eq(h.bot.sent.map((row) => row.kind), ['private', 'private'], '私聊走 sendPrivateMessage');
  } finally { h.cleanup(); }
}

console.log(`✓ test-p79-qq-long-message：${checks} 项断言（短/长/标点/URL/reply-at/CQ/失败/outbox/令牌）`);
