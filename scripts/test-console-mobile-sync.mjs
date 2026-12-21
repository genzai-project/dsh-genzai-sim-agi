#!/usr/bin/env node
/**
 * P59-R8：控制台 ↔ 手机同步（单一广播出口）。
 *
 * 钉住：
 * 1. 电脑控制台 sendOwner → 落盘成功后经 consoleChat.onRecord 广播**恰好一次**（修复电脑发手机收不到）；
 * 2. 手机来源 sendOwner → 只由 sendOwner 广播一次，mobile-chat 桥不再二次广播（手机不会收到两条）；
 * 3. 同 device+clientId 重试 / 重复 callId 不再广播；
 * 4. 广播记录带 characterId（多角色不串），且不含正文进日志（隐私）；
 * 5. 离线设备靠 sync 补（不需要广播），记录按 id 增量；
 * 6. 电脑控制台页仍是 1 秒可见性轮询（隐藏不轮询），手机发的话 1 秒内出现。
 * 7. P63-R1：status 的最新 id 不能顶走同步游标；重连按序补回不重复；首次无游标回最近 200；
 *    空记录 + 服务端更新 → 整窗补拉一次；SSE 与周期 sync 同时到只上屏一次；群游标不被私聊同步碰。
 *
 * 只写 %TEMP%/genzai-*；不连网关、不写项目 data/。
 * 运行：node scripts/test-console-mobile-sync.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createConsoleChatService } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { appendConsoleRecord, readConsoleRecords, readConsoleLog } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { createMobileChatBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';
import { applyStatusRows, mergeRecords, planSync } from '../plugins/dsh-genzai-sim-agi/mobile/sync-plan.js';
import { appendShortTerm } from '../src/memory-v2.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_SESSION = 'main-session-sync';
const roots = [];

function tempRoot(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-p59-sync-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

const recordsOf = (dir) => readConsoleRecords(dir, { limit: 50 });

function consoleSayEvents(callId, text) {
  return [
    {
      session: { id: MAIN_SESSION },
      event: {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'tool-call', id: callId, name: 'home_console_say', arguments: JSON.stringify({ text }) },
              { type: 'reasoning', text: '想一下' },
            ],
          },
        },
      },
    },
    { session: { id: MAIN_SESSION }, event: { type: 'tool/result', data: { message: { toolCallId: callId, isError: false } } } },
  ];
}

/** 一套「真 console-chat-service + 真 mobile-chat 桥 + 假广播」的最小装配。 */
function makeStack({ log = [], onlineDevices = ['dev-a'] } = {}) {
  const dir = tempRoot('stack');
  const character = { id: 'char-x', name: '小测', dir };
  const broadcasts = [];
  const notified = [];
  let bridge = null;
  const consoleChat = createConsoleChatService({
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir }),
    readSubsystemState: () => ({ sessions: { main: MAIN_SESSION } }),
    readQqConfig: () => ({ config: { ownerQQ: '100200300', timezone: 'Asia/Shanghai' } }),
    pluginLog: (message) => log.push(String(message)),
    appendShortTerm,
    onRecord: (record) => { notified.push(record); return bridge?.onRecord(record); },
    supervisor: {
      consoleState: () => ({ running: true, starting: false, waiting: false, turnActive: false, sessionId: MAIN_SESSION }),
      deliverConsole: async () => ({ ok: true, mode: 'wait' }),
    },
  });
  const fakeService = {
    onlineDevices: () => onlineDevices.slice(),
    broadcast: async (payload) => {
      const delivered = onlineDevices.slice();
      broadcasts.push({ ...payload, delivered });
      return { ok: true, delivered, failed: [] };
    },
  };
  bridge = createMobileChatBridge({
    replyWindowMs: 0,
    consoleChat,
    supervisor: { consoleState: () => ({ running: true, starting: false, waiting: false, turnActive: false }) },
    store: { readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }) },
    service: fakeService,
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir }),
    listCharacters: () => [character],
    readConsoleLog,
    log: (message) => log.push(String(message)),
  });
  return { dir, character, consoleChat, bridge, broadcasts, notified, log, fakeService };
}

const recordBroadcasts = (broadcasts) => broadcasts.filter((item) => item.action === 'record');

// ── 1. 电脑控制台 → 手机：onRecord 恰好一次，记录带角色 ─────────────────
{
  const stack = makeStack();
  const text = '电脑控制台说：今晚早点睡';
  const sent = await stack.consoleChat.sendOwner(text, { now: Date.parse('2026-12-08T15:00:00.000Z') });
  eq(sent.ok, true, '电脑控制台：发送成功');
  eq(stack.notified.length, 1, '电脑控制台：onRecord 恰好一次');
  eq(recordBroadcasts(stack.broadcasts).length, 1, '电脑控制台：广播恰好一次（修复电脑→手机）');
  const broadcast = recordBroadcasts(stack.broadcasts)[0];
  eq(broadcast.record.id, sent.message.id, '电脑控制台：广播的是同一条记录');
  eq(broadcast.record.characterId, 'char-x', '电脑控制台：广播记录带 characterId');
  eq(broadcast.record.role, 'owner', '电脑控制台：广播记录 role=owner');
  eq(broadcast.record.source, 'console', '电脑控制台：广播 source=console');
  eq(broadcast.record.v, 1, '电脑控制台：广播记录 v=1');
  eq(broadcast.record.text, text, '电脑控制台：广播正文一致');
  eq(stack.notified[0].characterId, 'char-x', '电脑控制台：onRecord 记录带 characterId');
  ok(!stack.log.some((line) => line.includes(text)), '电脑控制台：日志不含正文');
  eq(recordsOf(stack.dir).length, 1, '电脑控制台：只写一条 console-log');
  // 电脑控制台本来就没有幂等键：再来一句是另一条记录。
  await stack.consoleChat.sendOwner('第二句', { now: Date.parse('2026-12-08T15:00:01.000Z') });
  eq(recordBroadcasts(stack.broadcasts).length, 2, '电脑控制台：每条新记录各广播一次');
}

// ── 2. 手机发 → 只广播一次（桥不再二次广播）──────────────────────────────
{
  const stack = makeStack();
  const text = '手机说：我在楼下';
  const sent = await stack.bridge.onAction({
    action: 'send',
    payload: { text, clientId: 'cid-sync-1' },
    session: { deviceId: 'dev-a' },
  });
  eq(sent.ok, true, '手机发：回执 ok');
  eq(sent.payload.message?.id?.length > 0, true, '手机发：回执带记录 id');
  eq(recordBroadcasts(stack.broadcasts).length, 1, '手机发：记录只广播一次（不再二次广播）');
  eq(recordBroadcasts(stack.broadcasts)[0].record.id, sent.payload.message.id, '手机发：广播与回执同一条');
  eq(recordBroadcasts(stack.broadcasts)[0].record.source, 'mobile', '手机发：广播 source=mobile');
  eq(recordBroadcasts(stack.broadcasts)[0].record.characterId, 'char-x', '手机发：广播带 characterId');
  eq(stack.notified.length, 1, '手机发：onRecord 一次');
  // 同 clientId 重试：不再写、不再广播。
  const again = await stack.bridge.onAction({
    action: 'send',
    payload: { text, clientId: 'cid-sync-1' },
    session: { deviceId: 'dev-a' },
  });
  eq(again.ok, true, '手机发：同 clientId 重试 ok');
  eq(again.payload.message?.id, sent.payload.message.id, '手机发：重试回同一条记录');
  eq(recordBroadcasts(stack.broadcasts).length, 1, '手机发：重试不再广播');
  eq(stack.notified.length, 1, '手机发：重试不再 onRecord');
  eq(recordsOf(stack.dir).length, 1, '手机发：重试不重复写');
}

// ── 3. 她的回话：重复 callId 只广播一次 ─────────────────────────────────
{
  const stack = makeStack();
  const events = consoleSayEvents('call-sync-1', '她说：我听见了');
  for (const item of events) stack.consoleChat.observeSessionEvent(item.session, item.event);
  eq(stack.notified.length, 1, '她的回话：onRecord 一次');
  eq(recordBroadcasts(stack.broadcasts).length, 1, '她的回话：广播一次');
  eq(recordBroadcasts(stack.broadcasts)[0].record.role, 'assistant', '她的回话：role=assistant');
  for (const item of events) stack.consoleChat.observeSessionEvent(item.session, item.event);
  eq(stack.notified.length, 1, '她的回话：重复 callId 不再 onRecord');
  eq(recordBroadcasts(stack.broadcasts).length, 1, '她的回话：重复 callId 不再广播');
}

// ── 4. 离线设备靠 sync 补（不广播也不丢）────────────────────────────────
{
  const stack = makeStack({ onlineDevices: [] });
  const sent = await stack.consoleChat.sendOwner('电脑说的，手机离线', { now: Date.parse('2026-12-08T16:00:00.000Z') });
  eq(sent.ok, true, '离线设备：电脑发送成功');
  eq(recordBroadcasts(stack.broadcasts)[0]?.delivered?.length, 0, '离线设备：没有在线设备就不投递（靠 sync）');
  const sync = await stack.bridge.onAction({
    action: 'sync',
    payload: { characterId: 'char-x', since: '' },
    session: { deviceId: 'dev-a' },
  });
  eq(sync.ok, true, '离线设备：sync 成功');
  eq(sync.payload.records.length, 1, '离线设备：sync 补回 1 条');
  eq(sync.payload.records[0].id, sent.message.id, '离线设备：补回的是同一条');
  eq(sync.payload.records[0].characterId, 'char-x', '离线设备：sync 记录带 characterId');
  eq(sync.payload.records[0].text, '电脑说的，手机离线', '离线设备：sync 正文完整');
  eq(sync.payload.lastMessageId, sent.message.id, '离线设备：sync lastMessageId 是这条');
  eq(sync.payload.count, 1, '离线设备：sync count=1');
  // 再用 since 增量：没有新记录就是空。
  const sync2 = await stack.bridge.onAction({
    action: 'sync',
    payload: { characterId: 'char-x', since: sync.payload.records[0].id },
    session: { deviceId: 'dev-a' },
  });
  eq(sync2.payload.records.length, 0, '离线设备：按 id 增量不重复补');
}

// ── 4.1 P63-R1：status 不顶游标 / 重连补回 / 整窗补拉 / 去重 / 群隔离 ────────
{
  const stack = makeStack({ onlineDevices: [] });
  const base = Date.parse('2026-12-08T17:00:00.000Z');
  const first = await stack.consoleChat.sendOwner('第一句', { now: base });
  const second = await stack.consoleChat.sendOwner('第二句', { now: base + 1000 });
  const third = await stack.consoleChat.sendOwner('第三句', { now: base + 2000 });

  // (a) status 带最新 id，但本地游标停在第一句；随后 sync 要能拿到中间两条。
  const status = await stack.bridge.onAction({
    action: 'status', payload: { characterId: 'char-x' }, session: { deviceId: 'dev-a' },
  });
  eq(status.ok, true, 'P63-R1 status：回包 ok');
  eq(status.payload.characters[0].lastMessageId, third.message.id, 'P63-R1 status：服务端给出「最新一条」id');
  const localCursors = { 'char-x': first.message.id };
  const applied = applyStatusRows({
    characters: status.payload.characters, activeCharacterId: 'char-x', cursors: localCursors,
  });
  eq(applied.cursors['char-x'], first.message.id, 'P63-R1 status：本地游标不被最新 id 顶走');
  const gapSync = await stack.bridge.onAction({
    action: 'sync', payload: { characterId: 'char-x', since: applied.cursors['char-x'] }, session: { deviceId: 'dev-a' },
  });
  eq(gapSync.payload.records.map((row) => row.id).join(','),
    [second.message.id, third.message.id].join(','), 'P63-R1 status 后 sync：中间记录按序补回');
  eq(gapSync.payload.truncated, false, 'P63-R1 sync：连续增量不标 truncated');

  // 客户端计划：游标按交付的最后一条前进。
  const gapPlan = planSync({
    characterId: 'char-x', since: first.message.id, cursors: localCursors,
    records: gapSync.payload.records, lastMessageId: gapSync.payload.lastMessageId,
  });
  eq(gapPlan.nextCursor, third.message.id, 'P63-R1 planSync：游标 = 本次交付的最后一条');
  eq(gapPlan.refetchFull, false, 'P63-R1 planSync：有交付不整窗补拉');
}

{
  // (b) 离线期间电脑写 3 条，重连按序补回、不重复。
  const stack = makeStack({ onlineDevices: [] });
  const base = Date.parse('2026-12-08T18:00:00.000Z');
  const texts = ['离线一', '离线二', '离线三'];
  const sent = [];
  for (let i = 0; i < texts.length; i += 1) {
    sent.push(await stack.consoleChat.sendOwner(texts[i], { now: base + i * 1000 }));
  }
  const back = await stack.bridge.onAction({
    action: 'sync', payload: { characterId: 'char-x', since: '' }, session: { deviceId: 'dev-a' },
  });
  eq(back.payload.records.length, 3, 'P63-R1 重连：3 条按序补回');
  eq(back.payload.records.map((row) => row.text).join('|'), texts.join('|'), 'P63-R1 重连：顺序与发送一致');
  eq(back.payload.records.map((row) => row.id).join(','), sent.map((row) => row.message.id).join(','),
    'P63-R1 重连：id 与落盘一致');
  const again = await stack.bridge.onAction({
    action: 'sync', payload: { characterId: 'char-x', since: sent[2].message.id }, session: { deviceId: 'dev-a' },
  });
  eq(again.payload.records.length, 0, 'P63-R1 重连：补完再拉不重复');
  // SSE 先到 + 周期 sync 同时到：按 id 去重只留一条。
  const sseRows = [{ id: sent[0].message.id, at: sent[0].message.at, text: texts[0] }];
  const merged = mergeRecords(sseRows, back.payload.records);
  eq(merged.length, 3, 'P63-R1 去重：SSE 与周期 sync 同一条只上屏一次');
  eq(mergeRecords(merged, back.payload.records).length, 3, 'P63-R1 去重：重复合并仍是 3 条');
}

{
  // (c) 首次无游标 sync 回最近 200；>200 条且 since 不在窗口里 → truncated 标记。
  const stack = makeStack({ onlineDevices: [] });
  const base = Date.parse('2026-12-08T09:00:00.000Z');
  for (let i = 0; i < 205; i += 1) {
    appendConsoleRecord(stack.dir, { role: 'owner', text: `窗${i}`, at: new Date(base + i * 1000).toISOString() });
  }
  const firstSync = await stack.bridge.onAction({
    action: 'sync', payload: { characterId: 'char-x', since: '' }, session: { deviceId: 'dev-a' },
  });
  eq(firstSync.payload.records.length, 200, 'P63-R1 首次：无游标回最近 200 条窗口');
  eq(firstSync.payload.records[0].text, '窗5', 'P63-R1 首次：窗口从第 6 条开始');
  eq(firstSync.payload.records[199].text, '窗204', 'P63-R1 首次：窗口最后一条是最新');
  eq(firstSync.payload.truncated, false, 'P63-R1 首次：没有 since 不算 truncated');
  const stale = await stack.bridge.onAction({
    action: 'sync', payload: { characterId: 'char-x', since: 'cc-stale-not-in-window' }, session: { deviceId: 'dev-a' },
  });
  eq(stale.payload.truncated, true, 'P63-R1 窗口：since 不在窗口里 → truncated');
  eq(stale.payload.records.length, 200, 'P63-R1 窗口：truncated 时回整窗 200 条');
}

{
  // (d) records 为空但服务端 lastMessageId 更新 → 保留游标、整窗补拉一次。
  const cursors = { 'char-x': 'cc-old' };
  const gap = planSync({
    characterId: 'char-x', since: 'cc-old', cursors, records: [], lastMessageId: 'cc-new',
  });
  eq(gap.nextCursor, 'cc-old', 'P63-R1 补拉：没交付时游标不动');
  eq(gap.refetchFull, true, 'P63-R1 补拉：空记录 + 服务端更新 → 请求整窗补拉');
  eq(gap.serverLastId, 'cc-new', 'P63-R1 补拉：服务端最新 id 只作参考');
  // 整窗补拉回来后按最后一条前进。
  const full = planSync({
    characterId: 'char-x', since: '', cursors,
    records: [
      { id: 'cc-a', at: '2026-12-08T19:00:00.000Z' },
      { id: 'cc-b', at: '2026-12-08T19:00:01.000Z' },
    ],
    lastMessageId: 'cc-b',
  });
  eq(full.nextCursor, 'cc-b', 'P63-R1 补拉：补完按最后一条前进');
  eq(full.refetchFull, false, 'P63-R1 补拉：补完不再请求第二次');
}

{
  // (e) 同 id 在 SSE 与周期 sync 都到：合并后只上屏一次（按 at 稳定排序）。
  const at = '2026-12-08T20:00:00.000Z';
  const one = { id: 'cc-1', at, text: '同一条' };
  const two = { id: 'cc-2', at: '2026-12-08T20:00:01.000Z', text: '下一条' };
  const merged = mergeRecords([one], [two, { ...one, text: '同一条（重发）' }]);
  eq(merged.length, 2, 'P63-R1 去重：同 id 只上屏一次');
  eq(merged[0].text, '同一条（重发）', 'P63-R1 去重：同 id 内容以最新为准');
  eq(merged.map((row) => row.id).join(','), 'cc-1,cc-2', 'P63-R1 去重：按时间排序');
}

{
  // (f) 群游标/群消息是另一份数据，私聊 sync 不碰。
  const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
  const bridgeSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'mobile-chat.js'), 'utf8');
  const start = bridgeSrc.indexOf('function handleSync');
  const end = bridgeSrc.indexOf('function handleStatus');
  const syncBody = start >= 0 ? bridgeSrc.slice(start, end > start ? end : undefined) : '';
  ok(syncBody.length > 0, 'P63-R1 群隔离：找到 handleSync 实现');
  ok(!/group/i.test(syncBody), 'P63-R1 群隔离：私聊 sync 不读写群数据');
  ok(!syncBody.includes('groupCursors'), 'P63-R1 群隔离：私聊 sync 不碰群游标');
  const appSrc = fs.readFileSync(path.join(PLUGIN, 'mobile', 'app.js'), 'utf8');
  const privateBlock = appSrc.slice(appSrc.indexOf('async function refreshStatus'), appSrc.indexOf('function openS2c'));
  ok(privateBlock.length > 0 && !privateBlock.includes('state.groupCursors'), 'P63-R1 群隔离：私聊 status/sync 不碰群游标');
}

// ── 5. 没有角色/失败不广播 ───────────────────────────────────────────────
{
  const dir = tempRoot('nochar');
  const notified = [];
  const broadcasts = [];
  const service = createConsoleChatService({
    readCurrentCharacter: () => null,
    characterPaths: () => null,
    readSubsystemState: () => ({}),
    readQqConfig: () => ({ config: {} }),
    pluginLog: () => {},
    appendShortTerm,
    onRecord: (record) => notified.push(record),
    supervisor: { consoleState: () => ({ running: true }), deliverConsole: async () => ({ ok: true, mode: 'wait' }) },
  });
  const failed = await service.sendOwner('没人接', { now: 1 });
  eq(failed.ok, false, '没有角色：发送失败');
  eq(failed.code, 'CONSOLE_NO_CHARACTER', '没有角色：错误码');
  eq(notified.length, 0, '没有角色：不调 onRecord');
  eq(broadcasts.length, 0, '没有角色：不广播');
}

// ── 6. 静态：单一出口 + 控制台 1 秒可见性轮询 ────────────────────────────
{
  const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
  const serviceSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'console-chat-service.js'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'mobile-chat.js'), 'utf8');
  const consoleUi = fs.readFileSync(path.join(PLUGIN, 'src-ui', '11c-console-chat.js'), 'utf8');
  ok(/written\.duplicate !== true[\s\S]{0,200}notifyRecord\(record\)/.test(serviceSrc),
    '单一出口：sendOwner 写盘成功且非重复后 notifyRecord');
  const flushStart = bridgeSrc.indexOf('async function flushPacingRound');
  const flushEnd = bridgeSrc.indexOf('async function', flushStart + 10);
  const flushBody = flushStart >= 0 ? bridgeSrc.slice(flushStart, flushEnd > flushStart ? flushEnd : undefined) : '';
  ok(!/action:\s*'record'/.test(flushBody), '桥 flushPacingRound 里没有 record 二次广播');
  ok(consoleUi.includes('const CONSOLE_POLL_MS = 1000'), '控制台页 1 秒轮询');
  ok(/document\.hidden/.test(consoleUi), '控制台页隐藏时不轮询');
  ok(consoleUi.includes("addEventListener(\"visibilitychange\""), '控制台页可见时立即补一次');
  ok(consoleUi.includes('CONSOLE_TIMEOUT_MS = 3000'), '控制台页 3 秒超时兜底');
}

for (const dir of roots) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log(`✅ test-console-mobile-sync（${passed} 断言）`);
