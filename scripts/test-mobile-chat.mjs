#!/usr/bin/env node
/**
 * P56-R5：手机聊天接入主循环。
 *
 * 钉住：
 * 1. `console-chat-service`：手机来源抬头/`source`/`deviceId`/`clientId`、进程内幂等
 *    （同 device+idemKey 10 分钟内同一结果、不重复写/不重复投；过期后可再发）、
 *    电脑控制台文案与记录形状 0 变化、`onRecord` 只在“写盘成功且非重复”触发
 *    （失败/重复不触发、钩子抛错或异步失败不拖垮主流程）；
 * 2. `sessions.prompt`：字符串 / parts 数组、非法块丢弃、steer→queue 回退保留 parts、
 *    非 busy 错误不重试；
 * 3. `supervisor.deliverConsole`：wait（只写 mainWakeAt，不 prompt）/ steer / queue（parts 透传）/
 *    queued（都失败但有收件箱 → deferred）/ 字符串调用仍兼容；
 * 4. `mobile-service.broadcast/onlineDevices`：只发在线设备、发送方也在内、每会话 s2c 串行 ctr、
 *    离线设备不补、广播体可解密回原文；
 * 5. `mobile-chat` 桥：send 参数/回执/失败码映射（MAIN_OFF/STARTING）/4000 字/未知 action、
 *    sync 游标、status 形状、ack 只动内存、onRecord 扇出、响应无路径/密钥。
 *
 * 不启动 DSH/桥接、不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleChatService } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import {
  appendConsoleRecord, readConsoleRecords, readConsoleLog,
} from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { createSubsystemSessionManager } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { createMobileService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import {
  MOBILE_CLIENT_ID_RE, MOBILE_TEXT_MAX, createMobileChatBridge,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';
import { openEnvelope } from '../src/mobile/protocol.js';
import { randomBytes } from '../src/mobile/crypto.js';
import { appendShortTerm } from '../src/memory-v2.js';

let failures = 0;
function ok(condition, label, extra = '') {
  if (condition) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const OWNER_QQ = '100200300';
const MAIN_SESSION = 'main-session-1';
const roots = [];

function tempRoot(tag = 'chat') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-mobile-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

function recordsOf(dir) { return readConsoleRecords(dir, { limit: 50 }); }

function makeConsoleService(dir, {
  state = { running: true, starting: false, waiting: false, turnActive: false, sessionId: MAIN_SESSION },
  deliver = async () => ({ ok: true, mode: 'wait' }),
  onRecord = null,
  logs = [],
  calls = [],
} = {}) {
  const character = { id: 'char-x', name: '小测', dir };
  return createConsoleChatService({
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir }),
    readSubsystemState: () => ({ sessions: { main: MAIN_SESSION } }),
    readQqConfig: () => ({ config: { ownerQQ: OWNER_QQ, timezone: 'Asia/Shanghai' } }),
    pluginLog: (message) => logs.push(String(message)),
    appendShortTerm,
    appendConsoleRecord,
    onRecord,
    supervisor: {
      consoleState: () => state,
      deliverConsole: async (text, opts = {}) => { calls.push({ text, opts }); return deliver(text, opts); },
    },
  });
}

/** 事件夹具：一条 home_console_say 工具调用 + 它的 tool/result。 */
function consoleSayEvents(callId, text, { failed = false } = {}) {
  return [
    {
      session: { id: MAIN_SESSION },
      event: {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'tool-call', id: callId, name: 'home_console_say', arguments: JSON.stringify({ text }) },
              { type: 'reasoning', text: '先想一下' },
            ],
          },
          stream: [
            { type: 'reasoning-chunks', time0: 1000, index: 0 },
            { type: 'chunk', time: 1646, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先想一下' } } },
          ],
        },
      },
    },
    {
      session: { id: MAIN_SESSION },
      event: {
        type: 'tool/result',
        data: { message: { toolCallId: callId, isError: failed } },
      },
    },
  ];
}

try {
  // ── 1. console-chat-service：来源 / 幂等 / 钩子 ─────────────────────────
  {
    // 1a) 电脑控制台：抬头/记录形状与 P46 一致（不新增 source/deviceId/clientId 字段）。
    const dir = tempRoot('console');
    const calls = [];
    const service = makeConsoleService(dir, { calls });
    const res = await service.sendOwner('电脑说一句', { now: Date.parse('2026-12-02T12:10:00.000Z') });
    ok(res.ok === true, '电脑控制台：发送成功', JSON.stringify(res));
    ok(calls[0].text.startsWith('【主人在控制台说话】2026-12-02 20:10'), '电脑控制台：抬头保持原文案');
    ok(Array.isArray(calls[0].opts.parts) && calls[0].opts.parts[0].type === 'text', '电脑控制台：也带 text parts');
    ok(calls[0].opts.parts[0].text === calls[0].text, '电脑控制台：parts 正文与 block 一致');
    const rec = recordsOf(dir)[0];
    ok(rec.source === undefined && rec.deviceId === undefined && rec.clientId === undefined,
      '电脑控制台：记录不新增来源字段（字节与 P46 一致）', JSON.stringify(rec));
  }

  {
    // 1b) 手机来源：抬头/记录字段/短时不变。
    const dir = tempRoot('mobile');
    const calls = [];
    const service = makeConsoleService(dir, { calls });
    const res = await service.sendOwner('手机说一句', {
      now: Date.parse('2026-12-02T12:20:00.000Z'),
      source: 'mobile',
      deviceId: 'dev-aaaa',
      idemKey: 'client-0001',
    });
    ok(res.ok === true, '手机来源：发送成功', JSON.stringify(res));
    ok(calls[0].text.startsWith('【主人从手机说话】2026-12-02 20:20'), '手机来源：抬头是「主人从手机说话」');
    ok(/home_console_say/.test(calls[0].text) && /home_subsystem\(wait\)/.test(calls[0].text), '手机来源：尾注与电脑相同');
    const rec = recordsOf(dir)[0];
    ok(rec.source === 'mobile', '手机来源：记录 source=mobile');
    ok(rec.deviceId === 'dev-aaaa', '手机来源：记录带 deviceId');
    ok(rec.clientId === 'client-0001', '手机来源：记录 clientId = 幂等键');
    ok(res.message.inboxId.startsWith('cm-'), '手机来源：回执带 inboxId');
    const pending = readSubsystemState(dir, 'char-x');
    ok(typeof pending === 'object', '手机来源：角色状态可读');
  }

  {
    // 1c) 幂等：同 device+idemKey 10 分钟内重复 → 同一结果、不重复写/不重复投。
    const dir = tempRoot('idem');
    const calls = [];
    const service = makeConsoleService(dir, { calls });
    const now = Date.parse('2026-12-02T12:30:00.000Z');
    const opts = { now, source: 'mobile', deviceId: 'dev-aaaa', idemKey: 'client-same' };
    const first = await service.sendOwner('只写一次', opts);
    const second = await service.sendOwner('只写一次', opts);
    ok(first.ok === true && second.ok === true, '幂等：两次都算成功');
    ok(second.message.id === first.message.id, '幂等：第二次回同一条记录 id');
    ok(JSON.stringify(second) === JSON.stringify(first), '幂等：第二次回同一结果');
    ok(recordsOf(dir).length === 1, '幂等：不重复写 console-log');
    ok(calls.length === 1, '幂等：不重复投递');
    // 另一台设备同 clientId：互不影响（各自重试）。
    await service.sendOwner('只写一次', { ...opts, deviceId: 'dev-bbbb' });
    ok(recordsOf(dir).length === 2, '幂等：按 deviceId 隔离');
    ok(calls.length === 2, '幂等：另一台设备独立投递');
    // 10 分钟后重发：允许（TTL = 10 分钟）。
    await service.sendOwner('只写一次', { ...opts, now: now + 10 * 60 * 1000 + 1 });
    ok(recordsOf(dir).length === 3, '幂等：窗口过后可再发');
    ok(calls.length === 3, '幂等：窗口过后重新投递');
  }

  {
    // 1d) 电脑控制台不做幂等（没有 deviceId/idemKey）：两次都写。
    const dir = tempRoot('noidem');
    const service = makeConsoleService(dir);
    await service.sendOwner('电脑重复', { now: 1 });
    await service.sendOwner('电脑重复', { now: 1 });
    ok(recordsOf(dir).length === 2, '电脑控制台：无幂等键，两次都写（P46 行为不变）');
  }

  {
    // 1e) onRecord：成功且非重复才触发；失败/重复不触发；抛错不拖垮主流程。
    const dir = tempRoot('hook');
    const seen = [];
    const service = makeConsoleService(dir, { onRecord: (record) => { seen.push(record); } });
    const events = consoleSayEvents('call_ok', '今天有点累');
    for (const item of events) service.observeSessionEvent(item.session, item.event);
    ok(seen.length === 1, 'onRecord：成功落盘触发一次', String(seen.length));
    ok(seen[0]?.role === 'assistant' && seen[0]?.callId === 'call_ok', 'onRecord：收到 assistant 记录');
    ok(recordsOf(dir).length === 1, 'onRecord：记录已落盘');
    for (const item of events) service.observeSessionEvent(item.session, item.event);
    ok(seen.length === 1, 'onRecord：重复提交不再触发');
    ok(recordsOf(dir).length === 1, 'onRecord：重复提交不重复写');
    for (const item of consoleSayEvents('call_fail', '不会写', { failed: true })) {
      service.observeSessionEvent(item.session, item.event);
    }
    ok(seen.length === 1, 'onRecord：工具失败不触发');
    ok(recordsOf(dir).length === 1, 'onRecord：工具失败不写记录');

    const throwDir = tempRoot('hookthrow');
    const throwing = makeConsoleService(throwDir, { onRecord: () => { throw new Error('钩子炸了'); } });
    for (const item of consoleSayEvents('call_throw', '照样写')) throwing.observeSessionEvent(item.session, item.event);
    ok(recordsOf(throwDir).length === 1, 'onRecord：钩子抛错不影响写盘');

    const asyncDir = tempRoot('hookasync');
    const asyncService = makeConsoleService(asyncDir, {
      onRecord: () => Promise.reject(new Error('异步钩子失败')),
    });
    for (const item of consoleSayEvents('call_async', '照样写')) asyncService.observeSessionEvent(item.session, item.event);
    await sleep(20);
    ok(recordsOf(asyncDir).length === 1, 'onRecord：异步失败不影响写盘');
  }

  {
    // 1f) 4000 字边界（服务层，手机来源）。
    const dir = tempRoot('limit');
    const service = makeConsoleService(dir);
    const exact = await service.sendOwner('字'.repeat(4000), { source: 'mobile', deviceId: 'dev-aaaa', idemKey: 'k-4000' });
    ok(exact.ok === true, '4000 字：允许', JSON.stringify(exact));
    const over = await service.sendOwner('字'.repeat(4001), { source: 'mobile', deviceId: 'dev-aaaa', idemKey: 'k-4001' });
    ok(over.ok === false && over.code === 'CONSOLE_TOO_LONG', '4001 字：CONSOLE_TOO_LONG');
    const off = await makeConsoleService(tempRoot('off'), { state: { running: false } })
      .sendOwner('关着发', { source: 'mobile', deviceId: 'dev-aaaa', idemKey: 'k-off' });
    ok(off.code === 'CONSOLE_MAIN_OFF', '主循环关：CONSOLE_MAIN_OFF（服务层原码）');
    const starting = await makeConsoleService(tempRoot('starting'), { state: { running: false, starting: true } })
      .sendOwner('启动中', { source: 'mobile', deviceId: 'dev-aaaa', idemKey: 'k-starting' });
    ok(starting.code === 'CONSOLE_STARTING', '主循环启动中：CONSOLE_STARTING（服务层原码）');
  }

  // ── 2. sessions.prompt：字符串 / parts ────────────────────────────────
  {
    const dir = tempRoot('sessions');
    const prompts = [];
    let behavior = async () => ({ ok: true });
    const manager = createSubsystemSessionManager({
      ctx: {
        get(name) {
          if (name !== 'sessionController') return null;
          return { prompt: async (request) => { prompts.push(request); return behavior(request); } };
        },
      },
      dshHome: dir,
      pluginLog: () => {},
    });
    const textOnly = await manager.prompt('s-1', '你好');
    ok(textOnly.ok === true && textOnly.mode === 'queue', 'sessions.prompt：字符串投递成功');
    ok(prompts[0].content.length === 1 && prompts[0].content[0].type === 'text'
      && prompts[0].content[0].text === '你好', 'sessions.prompt：字符串包成单个 text 块');

    prompts.length = 0;
    const parts = [
      { type: 'text', text: '看这张' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'bogus', text: '丢掉' },
      null,
    ];
    await manager.prompt('s-1', parts, { mode: 'queue' });
    ok(prompts[0].content.length === 2, 'sessions.prompt：parts 投递，非法块被丢弃', JSON.stringify(prompts[0].content));
    ok(prompts[0].content[1].type === 'image' && prompts[0].content[1].mediaType === 'image/png',
      'sessions.prompt：图片块按 DSH SessionPromptRequest 用 mediaType 带上（内部 mimeType 自动翻译）');

    prompts.length = 0;
    await manager.prompt('s-1', [{ type: 'bogus' }]);
    ok(prompts[0].content.length === 1 && prompts[0].content[0].type === 'text'
      && prompts[0].content[0].text === '', 'sessions.prompt：全非法块退化成空 text 块');

    // steer-unavailable → 回退 queue，parts 不丢。
    prompts.length = 0;
    behavior = async (request) => {
      if (request.mode === 'steer') {
        const error = new Error('steer-unavailable');
        error.code = 'session/steer-unavailable';
        throw error;
      }
      return { ok: true };
    };
    const fallbackParts = [{ type: 'text', text: '插一句' }, { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' }];
    const steered = await manager.prompt('s-1', fallbackParts, { mode: 'steer' });
    ok(steered.ok === true && steered.fallback === true && steered.mode === 'queue',
      'sessions.prompt：steer 不可用回退 queue', JSON.stringify(steered));
    ok(prompts.length === 2 && prompts[1].mode === 'queue' && prompts[1].content.length === 2,
      'sessions.prompt：回退时 parts 不丢');

    // 非 busy 错误：立即失败（不重试到死），错误码原样带回。
    prompts.length = 0;
    behavior = async () => {
      const error = new Error('对方会话不见了');
      error.code = 'session/not-found';
      throw error;
    };
    const failed = await manager.prompt('s-1', '发不出去');
    ok(failed.ok === false && failed.code === 'session/not-found', 'sessions.prompt：非 busy 错误立即失败');
    ok(prompts.length === 1, 'sessions.prompt：非 busy 错误不重试', String(prompts.length));
  }

  // ── 3. supervisor.deliverConsole：wait / steer / queue / queued ────────
  {
    const dir = tempRoot('supervisor');
    const CHARACTER_ID = 'char-p56';
    const prompts = [];
    let failPrompts = false;
    const ctx = {
      get(name) {
        if (name === 'workspaceController') {
          return {
            create: async () => ({ workspaceId: 'ws-1' }),
            rename: async () => ({}),
            archiveSession: async () => ({}),
          };
        }
        if (name === 'sessionController') {
          return {
            inspect: async () => ({ ok: true }),
            create: async () => ({}),
            rename: async () => ({}),
            selectModel: async () => ({ ok: true }),
            prompt: async (request) => {
              if (failPrompts) {
                const error = new Error('投递不了');
                error.code = 'session/not-found';
                throw error;
              }
              prompts.push(request);
              return { ok: true };
            },
            cancel: async () => ({}),
          };
        }
        return null;
      },
    };
    const sup = createSubsystemSupervisor({
      ctx,
      dshHome: dir,
      workRoot: dir,
      readQqConfig: () => ({
        config: {
          subsystems: { main: { enabled: true } },
          dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
        },
      }),
      readCurrentCharacter: () => ({ id: CHARACTER_ID, name: '测试', dir }),
      characterPaths: () => ({ dir }),
      pluginLog: () => {},
      bridgeStatus: async () => ({ running: true }),
      startBridge: null,
      callBridge: async () => ({ ok: true, data: { ok: true } }),
      getSchedulerStatus: () => ({ running: false }),
    });
    try {
      await sup.reconcile();
      const mainState = sup.consoleState();
      ok(mainState.running === true && Boolean(mainState.sessionId), 'supervisor：主循环已起（测试夹具）', JSON.stringify(mainState));
      const mainSid = mainState.sessionId;
      prompts.length = 0;

      const parts = [{ type: 'text', text: '手机来的正文' }];
      // 3a) wait：只写 mainWakeAt，不 prompt。必须真有活跃回合，才算是“活着的 wait”。
      sup.observeSessionEvent({ id: mainSid }, { type: 'turn/start' });
      patchSubsystemState(dir, CHARACTER_ID, (next) => { next.mainWaitingSince = Date.now(); next.mainWaitEventDriven = true; return next; });
      const waited = await sup.deliverConsole('手机来的正文', { parts, inboxId: 'inbox-1' });
      ok(waited.ok === true && waited.mode === 'wait', 'deliverConsole：wait 模式', JSON.stringify(waited));
      ok(prompts.length === 0, 'deliverConsole：wait 不投递提示词');
      ok(Number(readSubsystemState(dir, CHARACTER_ID).mainWakeAt) > 0, 'deliverConsole：wait 写 mainWakeAt');
      patchSubsystemState(dir, CHARACTER_ID, (next) => { next.mainWaitingSince = 0; return next; });
      sup.observeSessionEvent({ id: mainSid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

      // 3a2) 死等待标记（回合已结束/桥接重启后 mainWaitingSince 残留）：不能只写 mainWakeAt，
      //      必须清掉死标记并真实 queue 投递，主循环才会醒。
      patchSubsystemState(dir, CHARACTER_ID, (next) => {
        next.mainWaitingSince = Date.now() - 60000;
        next.mainWaitEventDriven = true;
        next.mainWakeAt = 0;
        return next;
      });
      const healed = await sup.deliverConsole('死等待里来的手机消息', { parts, inboxId: 'inbox-stale' });
      const afterHeal = readSubsystemState(dir, CHARACTER_ID);
      ok(healed.ok === true && healed.mode === 'queue', 'deliverConsole：死等待标记（turn 不活跃）→ 清标记并 queue 投递', JSON.stringify(healed));
      ok(prompts.length === 1 && prompts[0].mode === 'queue', 'deliverConsole：死等待后真实投递一次 queue（不写空 mainWakeAt）');
      ok(Number(afterHeal.mainWaitingSince) === 0 && afterHeal.mainWaitEventDriven === false, 'deliverConsole：死等待标记被清理');
      prompts.length = 0;

      // 3a2a) P76-S3 G3：带心跳但心跳已过期（桥接卡死/半死）→ 仍是死标记，清掉并 queue。
      patchSubsystemState(dir, CHARACTER_ID, (next) => {
        next.mainWaitingSince = Date.now() - 10000;
        next.mainWaitEventDriven = true;
        next.mainWaitHeartbeatAt = Date.now() - 60000;
        next.mainWaitPollMs = 500;
        next.mainWaitPid = process.pid;
        next.mainWakeAt = 0;
        return next;
      });
      const healedExpired = await sup.deliverConsole('心跳过期的等待里来的手机消息', { parts, inboxId: 'inbox-stale-hb' });
      const afterExpired = readSubsystemState(dir, CHARACTER_ID);
      ok(healedExpired.ok === true && healedExpired.mode === 'queue', 'deliverConsole：心跳过期死标记 → 清标记并 queue 投递', JSON.stringify(healedExpired));
      ok(prompts.length === 1 && prompts[0].mode === 'queue', 'deliverConsole：心跳过期死标记后真实投递一次 queue');
      ok(Number(afterExpired.mainWaitingSince) === 0 && Number(afterExpired.mainWaitHeartbeatAt) === 0 && Number(afterExpired.mainWaitPollMs) === 0 && Number(afterExpired.mainWaitPid) === 0,
        'deliverConsole：过期心跳连同属主元数据被清理');
      prompts.length = 0;

      // 3a2b) 心跳“看起来新鲜”但属主 pid 已不在（桥接崩溃/重启）→ 立即视为死标记，queue 不阻塞。
      patchSubsystemState(dir, CHARACTER_ID, (next) => {
        next.mainWaitingSince = Date.now() - 1000;
        next.mainWaitEventDriven = true;
        next.mainWaitHeartbeatAt = Date.now();
        next.mainWaitPollMs = 500;
        next.mainWaitPid = 2147483647;
        next.mainWakeAt = 0;
        return next;
      });
      const healedDeadPid = await sup.deliverConsole('桥接崩溃残留的 wait 里来的手机消息', { parts, inboxId: 'inbox-stale-pid' });
      const afterDeadPid = readSubsystemState(dir, CHARACTER_ID);
      ok(healedDeadPid.ok === true && healedDeadPid.mode === 'queue', 'deliverConsole：属主 pid 已死的残留等待 → 立即清标记并 queue', JSON.stringify(healedDeadPid));
      ok(prompts.length === 1 && prompts[0].mode === 'queue' && Number(afterDeadPid.mainWaitingSince) === 0, 'deliverConsole：属主 pid 已死后真实 queue 投递且清标记');
      prompts.length = 0;

      // 3a2c) 真实活跃 HTTP wait（持续心跳 + 属主 pid 活着）；即使本夹具 turn.active=false（睡眠收尾），也不能误清。
      patchSubsystemState(dir, CHARACTER_ID, (next) => {
        next.mainWaitingSince = Date.now() - 1000;
        next.mainWaitEventDriven = true;
        next.mainWaitHeartbeatAt = Date.now();
        next.mainWaitPollMs = 500;
        next.mainWaitPid = process.pid;
        next.mainWakeAt = 0;
        return next;
      });
      const liveWaitDelivered = await sup.deliverConsole('活跃 HTTP wait 里来的手机消息', { parts, inboxId: 'inbox-live-wait' });
      const afterLiveWait = readSubsystemState(dir, CHARACTER_ID);
      ok(liveWaitDelivered.ok === true && liveWaitDelivered.mode === 'wait', 'deliverConsole：真实活跃 HTTP wait（turn 不活跃但心跳/pid 活着）→ wait 模式', JSON.stringify(liveWaitDelivered));
      ok(prompts.length === 0 && Number(afterLiveWait.mainWaitingSince) > 0 && Number(afterLiveWait.mainWakeAt) > 0, 'deliverConsole：活跃 wait 标记不被误清，只写 mainWakeAt 交给轮询者');
      patchSubsystemState(dir, CHARACTER_ID, (next) => {
        next.mainWaitingSince = 0; next.mainWaitEventDriven = false; next.mainWaitHeartbeatAt = 0; next.mainWaitPid = 0; next.mainWakeAt = 0;
        return next;
      });

      // 3b) queue（回合不活跃）：parts 交给 sessions。
      const queued = await sup.deliverConsole('手机来的正文', { parts, inboxId: 'inbox-2' });
      ok(queued.ok === true && queued.mode === 'queue', 'deliverConsole：queue 模式', JSON.stringify(queued));
      ok(prompts.length === 1 && prompts[0].mode === 'queue', 'deliverConsole：queue 投递一次');
      ok(JSON.stringify(prompts[0].content) === JSON.stringify(parts), 'deliverConsole：queue 把 parts 交给会话', JSON.stringify(prompts[0].content));

      // 3c) steer（回合活跃）：parts 交给 sessions，模式 steer。
      prompts.length = 0;
      sup.observeSessionEvent({ id: mainSid }, { type: 'turn/start' });
      const steered = await sup.deliverConsole('手机来的正文', { parts, inboxId: 'inbox-3' });
      ok(steered.ok === true && steered.mode === 'steer', 'deliverConsole：steer 模式', JSON.stringify(steered));
      ok(prompts.length === 1 && prompts[0].mode === 'steer', 'deliverConsole：steer 投递一次');
      ok(JSON.stringify(prompts[0].content) === JSON.stringify(parts), 'deliverConsole：steer 把 parts 交给会话');
      sup.observeSessionEvent({ id: mainSid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

      // 3d) 字符串调用仍兼容（parts 空/缺省）。
      prompts.length = 0;
      const legacy = await sup.deliverConsole('纯字符串正文', { inboxId: '' });
      ok(legacy.ok === true && legacy.mode === 'queue', 'deliverConsole：字符串调用兼容', JSON.stringify(legacy));
      ok(prompts[0].content.length === 1 && prompts[0].content[0].text === '纯字符串正文',
        'deliverConsole：字符串包成单个 text 块');

      // 3e) queued：steer/queue 都失败，但收件箱有这条 → deferred。
      failPrompts = true;
      const deferred = await sup.deliverConsole('都失败但已收件', { inboxId: 'inbox-4' });
      ok(deferred.ok === true && deferred.mode === 'queued' && deferred.deferred === true,
        'deliverConsole：queued(deferred) 兜底', JSON.stringify(deferred));
      const hardFail = await sup.deliverConsole('连收件箱都没有', { inboxId: '' });
      ok(hardFail.ok === false && hardFail.code === 'CONSOLE_SEND', 'deliverConsole：一条都没留下才算硬失败');
      failPrompts = false;
    } finally {
      try { sup.stop('test-end'); } catch {}
    }
  }

  // ── 4. mobile-service.broadcast / onlineDevices ──────────────────────
  {
    const dir = tempRoot('broadcast');
    const store = {
      loadServerIdentity: () => ({
        ok: true,
        identity: { fingerprint: 'fp-test', storage: 'dpapi', encrypted: true, hardened: true, publicKey: 'pub' },
      }),
      identitySeed: () => new Uint8Array(32).fill(7),
      readDevices: () => ({ ok: true, devices: [] }),
      audit: () => {},
    };
    const service = createMobileService({ store, config: { enabled: true }, log: () => {} });
    function fakeSession(sid, deviceId) {
      return {
        sid, deviceId, keys: { s2cKey: randomBytes(32) },
        sendCtr: 0, sendQueue: Promise.resolve(), s2cCount: 0, c2sCount: 0, closed: false, sse: null,
      };
    }
    function fakeRes() {
      const chunks = [];
      return {
        chunks,
        writableEnded: false,
        destroyed: false,
        write(value) { chunks.push(String(value)); return true; },
        end() { this.writableEnded = true; },
      };
    }
    const sessionA = fakeSession('sid-a', 'dev-a');
    const sessionB = fakeSession('sid-b', 'dev-b');
    const resA = fakeRes();
    const resB = fakeRes();
    service.attachSse(sessionA, resA);
    service.attachSse(sessionB, resB);
    ok(service.onlineDevices().sort().join(',') === 'dev-a,dev-b', 'onlineDevices：SSE 连接即在线', JSON.stringify(service.onlineDevices()));

    const sent = await service.broadcast({ action: 'record', record: { id: 'cc-1', text: '她的话' } });
    ok(sent.ok === true && sent.delivered.sort().join(',') === 'dev-a,dev-b', 'broadcast：扇出到两台在线设备', JSON.stringify(sent));
    ok(resA.chunks.length === 2 && resB.chunks.length === 2, 'broadcast：每台一条 ready + 一条 e');
    ok(resA.chunks[1].startsWith('event: e\nid: 1\n'), 'broadcast：首个信封 ctr=1', resA.chunks[1].slice(0, 30));
    const dataLine = resA.chunks[1].split('\n').find((line) => line.startsWith('data: '));
    const envelope = JSON.parse(dataLine.slice(6));
    const opened = openEnvelope(envelope, { key: sessionA.keys.s2cKey, sid: 'sid-a', dir: 's2c' });
    ok(opened.ok === true && opened.payload.action === 'record' && opened.payload.record.id === 'cc-1',
      'broadcast：信封可用会话密钥解回原文');

    // 并发两次广播：每会话 ctr 串行、不重复（协议 §6 竞态测试点）。
    await Promise.all([
      service.broadcast({ action: 'record', record: { id: 'cc-2' } }),
      service.broadcast({ action: 'record', record: { id: 'cc-3' } }),
    ]);
    const ctrsA = resA.chunks.slice(2).map((chunk) => Number(chunk.split('\n')[1].replace('id: ', '')));
    const ctrsB = resB.chunks.slice(2).map((chunk) => Number(chunk.split('\n')[1].replace('id: ', '')));
    ok(ctrsA.join(',') === '2,3' && ctrsB.join(',') === '2,3', 'broadcast：每会话 ctr 串行不重', `${ctrsA} / ${ctrsB}`);
    ok(sessionA.sendCtr === 3 && sessionB.sendCtr === 3, 'broadcast：计数器各走各的');

    // 离线设备不补发。
    service.detachSse(sessionB);
    const before = resB.chunks.length;
    const offline = await service.broadcast({ action: 'record', record: { id: 'cc-4' } });
    ok(offline.delivered.join(',') === 'dev-a', 'broadcast：离线设备不在线列表', JSON.stringify(offline));
    ok(resB.chunks.length === before, 'broadcast：离线设备不补发（靠 sync）');
    ok(service.onlineDevices().join(',') === 'dev-a', 'onlineDevices：断开后不再在线');
    service.dispose();
  }

  // ── 5. mobile-chat 桥 ────────────────────────────────────────────────
  {
    const dir = tempRoot('bridge');
    const character = { id: 'char-x', name: '小测', dir };
    const records = [
      { v: 1, id: 'cc-1', at: '2026-12-02T12:00:00.000Z', role: 'owner', text: '早上好', thinking: '', thinkingMs: 0, asThought: false },
      {
        v: 1, id: 'cc-2', at: '2026-12-02T12:00:05.000Z', role: 'assistant', text: '早', thinking: '他醒了', thinkingMs: 646, asThought: true, callId: 'call_x',
      },
      {
        v: 1, id: 'cc-3', at: '2026-12-02T12:01:00.000Z', role: 'owner', text: '手机来的', source: 'mobile',
        deviceId: 'dev-a', clientId: 'cid-3', thinking: '', thinkingMs: 0, asThought: false,
      },
    ];
    const devices = [
      { id: 'dev-a', name: '手机A', state: 'active', lastSeenAt: '2026-12-02T12:00:00.000Z' },
      { id: 'dev-b', name: '手机B', state: 'active', lastSeenAt: '2026-12-02T11:00:00.000Z' },
      { id: 'dev-pending', name: '待确认', state: 'pending' },
      { id: 'dev-revoked', name: '旧机', state: 'active', revokedAt: 1700000000000 },
    ];
    const bridgeState = {
      mainEnabled: true, running: true, starting: false, waiting: true, turnActive: false,
      sessionId: 'genzai-main-charx', phase: 'waiting', lastError: '', contextTokens: 1234, heartbeatMs: 300000,
      character: { id: 'char-x', name: '小测' },
    };
    const broadcasts = [];
    const sendCalls = [];
    let sendResult = () => ({
      ok: true,
      message: {
        v: 1, id: 'cc-new', at: '2026-12-02T12:10:00.000Z', role: 'owner', text: '手机说的',
        source: 'mobile', deviceId: 'dev-a', clientId: 'cid-new', inboxId: 'cm-x',
      },
      delivery: { mode: 'wait' },
    });
    const fakeConsoleChat = {
      sendOwner: async (text, options) => {
        sendCalls.push({ text, options });
        return sendResult(text, options);
      },
    };
    const fakeService = {
      onlineDevices: () => ['dev-a'],
      broadcast: async (payload) => { broadcasts.push(payload); return { ok: true, delivered: ['dev-a', 'dev-b'] }; },
      // P65-R15：手机 status 的 connection（在家/出门 + tailnet 地址；公网地址不回）。
      status: () => ({
        gatewayMode: 'remote',
        remote: { enabled: true, allowTailnet: true },
        tailnetUrls: ['http://100.101.102.103:3199/m/', 'http://8.8.8.8:3199/m/'],
      }),
    };
    const bridge = createMobileChatBridge({
      // R13：这个测试钉的是聊天桥契约，用 0 = 立即发（节奏窗口另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat: fakeConsoleChat,
      supervisor: { consoleState: () => bridgeState },
      store: { readDevices: () => ({ ok: true, devices }) },
      service: fakeService,
      readCurrentCharacter: () => character,
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog: (targetDir, options = {}) => {
        const limit = Number(options.limit) || 200;
        return { messages: records.slice(-limit), total: records.length, hasMore: false, count: records.length };
      },
      log: () => {},
      now: () => Date.parse('2026-12-02T12:10:00.000Z'),
      // P59-R11：手机 status 里的 QQ 通道小徽标（宿主 qq-channels 服务的快照）。
      qqChannels: {
        snapshot: () => ({
          channels: [{ characterId: 'char-x', characterName: '小测', uinMasked: '2714****12', online: true, httpPort: 3000, wsPort: 3001 }],
        }),
      },
    });

    // 5a0) status：有通道的角色行带 qqChannel（打码、只有 connected/uinMasked）。

    // 5a) send 成功：参数/回执/扇出。
    const sendSession = { deviceId: 'dev-a' };
    {
      const statusWithChannel = await bridge.onAction({ action: 'status', payload: {}, session: sendSession });
      ok(statusWithChannel.ok === true, '桥 status：ok');
      const firstRow = statusWithChannel.payload?.characters?.[0];
      ok(Boolean(firstRow?.qqChannel), '桥 status：有通道时角色行带 qqChannel');
      ok(firstRow.qqChannel.connected === true && firstRow.qqChannel.uinMasked === '2714****12', '桥 status：qqChannel 只有 connected/uinMasked');
      ok(Object.keys(firstRow.qqChannel).sort().join(',') === 'connected,uinMasked', '桥 status：qqChannel 字段只有两个');
      ok(!JSON.stringify(firstRow.qqChannel).includes('2714529612'), '桥 status：qqChannel 不含明文 uin');
    }
    const sent = await bridge.onAction({ action: 'send', payload: { text: '  手机说的  ', clientId: 'cid-new' }, session: sendSession });
    ok(sent.ok === true && sent.payload.action === 'result', '桥 send：回 result 回执', JSON.stringify(sent));
    ok(sent.payload.clientId === 'cid-new' && sent.payload.ok === true, '桥 send：回执带 clientId/ok');
    ok(sent.payload.delivery?.mode === 'wait', '桥 send：回执带 delivery');
    ok(sent.payload.message?.id === 'cc-new', '桥 send：回执带记录');
    ok(sendCalls[0].text === '手机说的', '桥 send：正文去首尾空白后交给她');
    ok(sendCalls[0].options.source === 'mobile' && sendCalls[0].options.deviceId === 'dev-a'
      && sendCalls[0].options.idemKey === 'cid-new' && !('image' in sendCalls[0].options),
      '桥 send：sendOwner 参数 = source/deviceId/idemKey(=clientId)（R13 另带 pacingHint）', JSON.stringify(sendCalls[0].options));
    ok(String(sendCalls[0].options.pacingHint || '').includes('在听'), '桥 send：单条也带「继续听」提示');
    const recordBroadcasts = broadcasts.filter((item) => item.action === 'record');
    ok(recordBroadcasts.length === 0,
      '桥 send：不再自己广播记录（P59-R8 单一出口在 sendOwner，桥只回执 + pacing）');
    ok(!('inboxId' in (sent.payload.message || {})) && !('callId' in (sent.payload.message || {})),
      '桥 send：回执记录已白名单化（无 inboxId/callId）');

    // 5b) send 失败：主循环关/启动中映射成 MOBILE_*；其它码透传；抛错兜 MOBILE_INTERNAL。
    sendResult = () => ({ ok: false, status: 409, code: 'CONSOLE_MAIN_OFF', error: '主循环关着，控制台消息发不出去', hint: '先到「开关」页把主循环打开，再发消息' });
    const off = await bridge.onAction({ action: 'send', payload: { text: '关着', clientId: 'cid-off' }, session: sendSession });
    ok(off.ok === false && off.code === 'MOBILE_MAIN_OFF', '桥 send：CONSOLE_MAIN_OFF → MOBILE_MAIN_OFF');
    ok(/开关/.test(off.hint), '桥 send：MOBILE_MAIN_OFF 带可操作 hint', JSON.stringify(off));
    sendResult = () => ({ ok: false, status: 503, code: 'CONSOLE_STARTING', error: '启动中', hint: '几秒后再发' });
    const starting = await bridge.onAction({ action: 'send', payload: { text: '启动中', clientId: 'cid-start' }, session: sendSession });
    ok(starting.ok === false && starting.code === 'MOBILE_MAIN_STARTING', '桥 send：CONSOLE_STARTING → MOBILE_MAIN_STARTING');
    sendResult = () => ({ ok: false, status: 502, code: 'CONSOLE_SEND', error: '主循环没接', hint: '稍后重发' });
    const generic = await bridge.onAction({ action: 'send', payload: { text: '发不出', clientId: 'cid-gen' }, session: sendSession });
    ok(generic.ok === false && generic.code === 'CONSOLE_SEND' && generic.hint === '稍后重发',
      '桥 send：其它 console 码原样透传（保留 code/hint）');
    const throwingBridge = createMobileChatBridge({
      // R13：这个测试钉的是聊天桥契约，用 0 = 立即发（节奏窗口另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat: { sendOwner: async () => { throw new Error('炸了'); } },
      supervisor: { consoleState: () => bridgeState },
      store: { readDevices: () => ({ ok: true, devices }) },
      service: fakeService,
      readCurrentCharacter: () => character,
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog: () => ({ messages: [], total: 0 }),
      log: () => {},
    });
    const thrown = await throwingBridge.onAction({ action: 'send', payload: { text: '炸', clientId: 'cid-boom' }, session: sendSession });
    ok(thrown.ok === false && thrown.code === 'MOBILE_INTERNAL', '桥 send：sendOwner 抛错 → MOBILE_INTERNAL');
    sendResult = () => ({
      ok: true, message: { id: 'cc-new', role: 'owner', text: '手机说的', source: 'mobile', deviceId: 'dev-a' }, delivery: { mode: 'wait' },
    });

    // 5c) 校验：空/超长/clientId 非法/缺设备 id。
    const before = sendCalls.length;
    const empty = await bridge.onAction({ action: 'send', payload: { text: '   ', clientId: 'cid-1' }, session: sendSession });
    ok(empty.ok === false && empty.code === 'MOBILE_ENVELOPE_MALFORMED', '桥 send：空正文拒绝');
    const long = await bridge.onAction({ action: 'send', payload: { text: '字'.repeat(MOBILE_TEXT_MAX + 1), clientId: 'cid-1' }, session: sendSession });
    ok(long.ok === false && /4001/.test(long.error), '桥 send：4001 字拒绝', JSON.stringify(long));
    for (const badClientId of ['', 'a b', 'x'.repeat(65), 'bad\u0000id']) {
      const bad = await bridge.onAction({ action: 'send', payload: { text: '你好', clientId: badClientId }, session: sendSession });
      ok(bad.ok === false && bad.code === 'MOBILE_ENVELOPE_MALFORMED', `桥 send：clientId 非法拒绝（${JSON.stringify(badClientId) || '空'}）`);
    }
    const noDevice = await bridge.onAction({ action: 'send', payload: { text: '你好', clientId: 'cid-1' }, session: {} });
    ok(noDevice.ok === false && noDevice.code === 'MOBILE_DEVICE_UNKNOWN', '桥 send：缺会话设备 id 拒绝');
    ok(sendCalls.length === before, '桥 send：校验失败不调用 sendOwner');
    ok(MOBILE_CLIENT_ID_RE.test('abcdefghijklmnopqrstuv'), 'clientId：base64url 16B 合法');
    const exact = await bridge.onAction({ action: 'send', payload: { text: '字'.repeat(MOBILE_TEXT_MAX), clientId: 'cid-exact' }, session: sendSession });
    ok(exact.ok === true, '桥 send：正好 4000 字允许');

    // 5c-fix) P58-mobile-fix1：旧客户端会把首屏占位 'her' / 旧房间 id 当 characterId 发上来。
    // 找不到角色要回退当前角色（并记日志），不能回「这个角色不在了」把人卡死。
    const stale = await bridge.onAction({ action: 'send', payload: { text: '旧缓存', clientId: 'cid-stale', characterId: 'her' }, session: sendSession });
    ok(stale.ok === true, '桥 send：未知/占位角色 id 回退当前角色（不拒发）', JSON.stringify(stale).slice(0, 160));
    ok(stale.payload?.action === 'result' && stale.payload?.ok === true, '桥 send：回退后仍返回 result 回执');
    const staleSync = await bridge.onAction({ action: 'sync', payload: { characterId: 'her' }, session: sendSession });
    ok(staleSync.ok === true && staleSync.payload?.action === 'sync', '桥 sync：未知角色 id 也回退当前角色');
    const staleStatus = await bridge.onAction({ action: 'status', payload: { characterId: 'room-404' }, session: sendSession });
    ok(staleStatus.ok === true && staleStatus.payload?.action === 'status', '桥 status：未知角色 id 也回退当前角色');

    // 5d) 未知 action。
    const unknown = await bridge.onAction({ action: 'nope', payload: {}, session: sendSession });
    ok(unknown.ok === false && unknown.code === 'MOBILE_ACTION_UNKNOWN', '桥：未知 action → MOBILE_ACTION_UNKNOWN');

    // 5e) sync：游标之后 / 找不到 since 回最近窗口。
    const syncAfter = await bridge.onAction({ action: 'sync', payload: { since: 'cc-1' }, session: sendSession });
    ok(syncAfter.ok === true && syncAfter.payload.action === 'sync', '桥 sync：回 sync 载荷');
    ok(syncAfter.payload.records.map((item) => item.id).join(',') === 'cc-2,cc-3', '桥 sync：只回 since 之后的记录', JSON.stringify(syncAfter.payload.records.map((i) => i.id)));
    ok(syncAfter.payload.lastMessageId === 'cc-3', '桥 sync：lastMessageId 是最后一条');
    const missing = await bridge.onAction({ action: 'sync', payload: { since: 'cc-404' }, session: sendSession });
    ok(missing.payload.records.length === 3, '桥 sync：找不到 since → 回最近窗口');
    const noSince = await bridge.onAction({ action: 'sync', payload: {}, session: sendSession });
    ok(noSince.payload.records.length === 3, '桥 sync：没有 since 回最近窗口');
    const mobileRec = noSince.payload.records.find((item) => item.id === 'cc-3');
    ok(mobileRec.source === 'mobile' && mobileRec.deviceId === 'dev-a' && mobileRec.clientId === 'cid-3',
      '桥 sync：手机来源字段保留');
    ok(noSince.payload.records.find((item) => item.id === 'cc-1')?.source === 'console',
      '桥 sync：电脑控制台记录默认 source=console');
    ok(noSince.payload.records.find((item) => item.id === 'cc-2')?.thinking === '他醒了',
      '桥 sync：思考折叠字段保留');
    ok(!JSON.stringify(noSince.payload).includes('callId'), '桥 sync：不带内部 callId');

    // 5f) status：形状 + 房间在线/成员 + 不含路径/密钥。
    const status = await bridge.onAction({ action: 'status', payload: {}, session: sendSession });
    ok(status.ok === true && status.payload.action === 'status', '桥 status：回 status');
    ok(status.payload.character.id === 'char-x' && status.payload.character.name === '小测', '桥 status：当前角色（不含目录）');
    ok(status.payload.main?.running === true, '桥 status：main 是 consoleState()');
    ok(status.payload.room?.members?.some((member) => member.id === 'dev-a' && member.online === true),
      '桥 status：房间成员带在线状态');
    ok(status.payload.room?.members?.some((member) => member.id === 'dev-b' && member.online === false),
      '桥 status：离线成员在线=false');
    ok(!status.payload.room.members.some((member) => member.id === 'dev-pending' || member.id === 'dev-revoked'),
      '桥 status：pending/撤销设备不进房间');
    ok(status.payload.room?.members?.some((member) => member.id === 'her'), '桥 status：房间里有她');
    ok(status.payload.devices.length === 2 && status.payload.devices.every((item) => item.id && 'online' in item),
      '桥 status：devices 是安全成员摘要');
    ok(status.payload.lastMessageId === 'cc-3', '桥 status：lastMessageId 是最后一条');
    // P65-R15：连接方式 + 电脑 tailnet 地址（只认 100.64/10 / fd7a，公网地址丢掉）。
    ok(status.payload.connection?.mode === 'remote', '桥 status：connection.mode=remote');
    ok(status.payload.connection?.tailnetUrl === 'http://100.101.102.103:3199/m/', '桥 status：给电脑 tailnet 地址');
    ok(!JSON.stringify(status.payload.connection).includes('8.8.8.8'), '桥 status：公网地址不回');
    ok(Object.keys(status.payload.connection).sort().join(',') === 'mode,remote,tailnetUrl',
      '桥 status：connection 只多 tailnetUrl 一个字段');
    const statusText = JSON.stringify(status.payload);
    ok(!statusText.includes(dir), '桥 status：不含角色目录路径');
    ok(!/(ed25519|privatekey|seed|fingerprint|secret|bearer|authorization)/i.test(statusText),
      '桥 status：不含密钥/凭据字段名');
    ok(!/(\.dsh|AppData|Users\\|data\\mobile)/i.test(statusText), '桥 status：不含数据根路径');

    // 5g) ack：只动内存游标，不写盘。
    const ack = await bridge.onAction({ action: 'ack', payload: { lastMessageId: 'cc-2' }, session: sendSession });
    ok(ack.ok === true && ack.payload.action === 'ack' && ack.payload.lastMessageId === 'cc-2', '桥 ack：更新成功', JSON.stringify(ack));
    const statusAfterAck = await bridge.onAction({ action: 'status', payload: {}, session: sendSession });
    ok(statusAfterAck.payload.room?.cursors?.['dev-a'] === 'cc-2', '桥 ack：游标进房间（内存）');
    ok(recordsOf(dir).length === 0, '桥 ack：没写 console-log');
    ok(!fs.existsSync(path.join(dir, 'memory-v2', 'console-log.jsonl')), '桥 ack：没碰角色目录');
    const ackUnknown = await bridge.onAction({ action: 'ack', payload: { lastMessageId: 'cc-2' }, session: { deviceId: 'dev-unknown' } });
    ok(ackUnknown.ok === false && ackUnknown.code === 'MOBILE_DEVICE_UNKNOWN', '桥 ack：不在房间的设备拒绝');

    // 5h) onRecord：扇出 assistant 记录；没有 id 不扇出。
    broadcasts.length = 0;
    const hookResult = await bridge.onRecord({
      v: 1, id: 'cc-hook', at: '2026-12-02T12:20:00.000Z', role: 'assistant', text: '她回的',
      thinking: '想着', thinkingMs: 1200, asThought: true, callId: 'call_hook',
    });
    // P74-S5 R15：如果之前有「正在输入」状态，onRecord 在记录广播之后还会补一条 typing:false 的临时状态事件；
    // 记录本身仍只扇出一次（filter 掉 ephemeral typing 事件后断言）。
    const recordEvents = broadcasts.filter((b) => b.action === 'record');
    ok(hookResult.ok === true && recordEvents.length === 1, '桥 onRecord：扇出一次');
    ok(recordEvents[0].record.id === 'cc-hook' && recordEvents[0].record.source === 'console',
      '桥 onRecord：assistant 记录 source=console');
    ok(recordEvents[0].record.thinking === '想着' && recordEvents[0].record.thinkingMs === 1200,
      '桥 onRecord：带思考/用时（供手机折叠）');
    ok(!('callId' in recordEvents[0].record), '桥 onRecord：不带内部 callId');
    const badHook = await bridge.onRecord({ role: 'assistant', text: '没有 id' });
    ok(badHook.ok === false, '桥 onRecord：没有 id 不扇出');
  }

  {
    // 5i) 桥 + 真 console-chat-service + 真 mobile-service：send 落盘并扇出（同一条主循环）。
    const dir = tempRoot('e2e');
    const calls = [];
    let bridge = null;
    const consoleChat = makeConsoleService(dir, {
      calls,
      // P59-R8：生产装配就是 consoleChat.onRecord → mobileChat.onRecord（单一出口）。
      onRecord: (record) => { void bridge?.onRecord(record); },
    });
    const records = [];
    const fakeService = {
      onlineDevices: () => ['dev-a'],
      broadcast: async (payload) => { records.push(payload); return { ok: true, delivered: ['dev-a'] }; },
    };
    bridge = createMobileChatBridge({
      // R13：这个测试钉的是聊天桥契约，用 0 = 立即发（节奏窗口另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat,
      supervisor: { consoleState: () => ({ running: true, starting: false, waiting: false, turnActive: false }) },
      store: {
        readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }),
      },
      service: fakeService,
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir }),
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog,
      log: () => {},
      now: () => Date.parse('2026-12-02T12:40:00.000Z'),
    });
    const sent = await bridge.onAction({ action: 'send', payload: { text: '在吗', clientId: 'cid-e2e' }, session: { deviceId: 'dev-a' } });
    ok(sent.ok === true && sent.payload.message.id, '真链路：send 成功并回记录', JSON.stringify(sent));
    const stored = recordsOf(dir);
    ok(stored.length === 1 && stored[0].source === 'mobile' && stored[0].deviceId === 'dev-a' && stored[0].clientId === 'cid-e2e',
      '真链路：记录进 console-log（source/deviceId/clientId）', JSON.stringify(stored[0]));
    ok(calls.length === 1 && calls[0].text.startsWith('【主人从手机说话】'), '真链路：投递给她的是手机抬头');
    ok(records.filter((item) => item.action === 'record').length === 1
      && records.find((item) => item.action === 'record').record.id === stored[0].id,
      '真链路：落盘后广播同一条记录');
    const sync = await bridge.onAction({ action: 'sync', payload: {}, session: { deviceId: 'dev-a' } });
    ok(sync.payload.records.length === 1 && sync.payload.records[0].text === '在吗', '真链路：sync 读回 console-log');
    ok(sync.payload.records[0].source === 'mobile', '真链路：sync 记录带来源');
    ok(!JSON.stringify(sync.payload).includes(dir), '真链路：sync 响应不含目录路径');

    // 同 clientId 重发：不重复写/不重复投（服务层幂等）。
    const again = await bridge.onAction({ action: 'send', payload: { text: '在吗', clientId: 'cid-e2e' }, session: { deviceId: 'dev-a' } });
    ok(again.ok === true && again.payload.message.id === sent.payload.message.id, '真链路：同 clientId 重发回同一条记录');
    ok(recordsOf(dir).length === 1 && calls.length === 1, '真链路：同 clientId 重发不重复写/投');
  }

  {
    // 5j) onAction 交给真实 mobile-service：未知 action 走到网关错误路径。
    const dir = tempRoot('dispatch');
    const consoleChat = makeConsoleService(dir);
    const bridge = createMobileChatBridge({
      // R13：这个测试钉的是聊天桥契约，用 0 = 立即发（节奏窗口另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat,
      supervisor: { consoleState: () => ({ running: true }) },
      store: { readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }) },
      service: { onlineDevices: () => ['dev-a'], broadcast: async () => ({ ok: true, delivered: ['dev-a'], failed: [] }) },
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir }),
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog,
      log: () => {},
    });
    const store = {
      loadServerIdentity: () => ({ ok: true, identity: { fingerprint: 'fp', storage: 'dpapi', encrypted: true, hardened: true, publicKey: 'pub' } }),
      identitySeed: () => new Uint8Array(32).fill(3),
      readDevices: () => ({ ok: true, devices: [] }),
      audit: () => {},
    };
    const service = createMobileService({ store, config: {}, log: () => {}, onAction: bridge.onAction });
    const session = { sid: 'sid-x', deviceId: 'dev-a', keys: { s2cKey: randomBytes(32) }, sendQueue: Promise.resolve(), sendCtr: 0, s2cCount: 0, c2sCount: 0, closed: false, sse: null };
    const handled = await service.handleAction(session, { action: 'ack', lastMessageId: 'cc-1' });
    ok(handled.ok === true && handled.payload?.action === 'ack', '网关分发：ack 走桥', JSON.stringify(handled));
    const unknownAction = await service.handleAction(session, { action: 'upload' });
    ok(unknownAction.ok === false && unknownAction.code === 'MOBILE_ACTION_UNKNOWN',
      '网关分发：R5 未做的动作 → MOBILE_ACTION_UNKNOWN', JSON.stringify(unknownAction));
    service.dispose();
  }
  // ── 6. P58-R13：手机端列全部角色 / 未启用拒发 / 游标按角色隔离 ────────
  {
    const dirA = tempRoot('multi-a');
    const dirB = tempRoot('multi-b');
    const charA = { id: 'char-a', name: '角色甲', dir: dirA };
    const charB = { id: 'char-b', name: '角色乙', dir: dirB };
    const recordsByDir = {
      [dirA]: [
        { v: 1, id: 'cc-a1', at: '2026-12-02T12:00:00.000Z', role: 'owner', text: '甲的消息', thinking: '', thinkingMs: 0, asThought: false },
      ],
      [dirB]: [
        { v: 1, id: 'cc-b1', at: '2026-12-02T12:01:00.000Z', role: 'assistant', text: '乙的话', thinking: '', thinkingMs: 0, asThought: false },
      ],
    };
    const sendCalls = [];
    const fakeConsoleChat = {
      sendOwner: async (text, options) => {
        sendCalls.push({ text, options });
        return {
          ok: true,
          message: {
            id: `cc-new-${options.characterId}`, at: '2026-12-02T12:10:00.000Z', role: 'owner', text,
            source: 'mobile', deviceId: options.deviceId, clientId: options.idemKey, characterId: options.characterId,
          },
          delivery: { mode: 'wait' },
        };
      },
    };
    const bridge = createMobileChatBridge({
      replyWindowMs: 0,
      consoleChat: fakeConsoleChat,
      supervisor: {
        consoleState: (characterId) => ({
          running: String(characterId || 'char-a') === 'char-a',
          starting: false, turnActive: false, sessionId: 's',
          character: { id: String(characterId || 'char-a'), name: '' },
        }),
      },
      store: { readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }) },
      service: { onlineDevices: () => ['dev-a'], broadcast: async () => ({ ok: true, delivered: ['dev-a'] }) },
      listCharacters: () => [charA, charB],
      fleetSnapshot: () => ({
        foregroundId: 'char-a',
        characters: [
          { id: 'char-a', enabled: true },
          { id: 'char-b', enabled: false },
        ],
      }),
      readCurrentCharacter: () => charA,
      characterPaths: (id) => ({ id, dir: id === 'char-b' ? dirB : dirA }),
      readConsoleLog: (targetDir) => ({ messages: recordsByDir[targetDir] || [], total: 1, hasMore: false, count: 1 }),
      log: () => {},
      now: () => Date.parse('2026-12-02T12:10:00.000Z'),
    });
    const session = { deviceId: 'dev-a' };

    const statusA = await bridge.onAction({ action: 'status', payload: {}, session });
    ok(statusA.ok === true && Array.isArray(statusA.payload.characters) && statusA.payload.characters.length === 2,
      '多角色：status 列出全部角色', JSON.stringify(statusA.payload.characters));
    const rowA = statusA.payload.characters.find((item) => item.id === 'char-a');
    const rowB = statusA.payload.characters.find((item) => item.id === 'char-b');
    ok(rowA?.enabled === true && rowA?.isForeground === true, '多角色：A 已启用且是前台');
    ok(rowB?.enabled === false, '多角色：B 未启用');
    ok(rowA?.lastMessage?.id === 'cc-a1' && rowA?.lastMessage?.characterId === 'char-a', '多角色：A 的最近消息带角色 id');
    ok(rowB?.lastMessage?.id === 'cc-b1' && rowB?.lastMessage?.characterId === 'char-b', '多角色：B 的最近消息带角色 id');
    ok(statusA.payload.room?.character?.id === 'char-a', '多角色：默认房间是当前角色 A');

    const statusB = await bridge.onAction({ action: 'status', payload: { characterId: 'char-b' }, session });
    ok(statusB.payload.character?.id === 'char-b' && statusB.payload.room?.character?.id === 'char-b',
      '多角色：按 characterId 取 B 的房间');
    ok(statusB.payload.room?.id !== statusA.payload.room?.id, '多角色：两个角色房间 id 不同');

    // B 未启用 → 还没开机；A 可以聊。
    const denied = await bridge.onAction({ action: 'send', payload: { text: '乙在吗', clientId: 'cid-b', characterId: 'char-b' }, session });
    ok(denied.ok === false && denied.code === 'MOBILE_MAIN_OFF', '未启用角色拒发 MOBILE_MAIN_OFF', JSON.stringify(denied));
    ok(/还没开机/.test(String(denied.error || '')), '拒发提示「还没开机」', denied.error);
    ok(sendCalls.length === 0, '未启用角色没有投给主循环');

    const sentA = await bridge.onAction({ action: 'send', payload: { text: '甲在吗', clientId: 'cid-a', characterId: 'char-a' }, session });
    ok(sentA.ok === true && sentA.payload.message?.id === 'cc-new-char-a', '已启用角色能聊（回执带记录）', JSON.stringify(sentA));
    ok(sendCalls.length === 1 && sendCalls[0].options.characterId === 'char-a', '投递带目标角色 A', JSON.stringify(sendCalls[0]?.options));

    // 游标按角色隔离：ack A 不影响 B。
    const ackA = await bridge.onAction({ action: 'ack', payload: { characterId: 'char-a', lastMessageId: 'cc-a1' }, session });
    ok(ackA.ok === true && ackA.payload.characterId === 'char-a' && ackA.payload.lastMessageId === 'cc-a1', 'ack 按角色 A 落游标');
    const afterA = await bridge.onAction({ action: 'status', payload: { characterId: 'char-a' }, session });
    const afterB = await bridge.onAction({ action: 'status', payload: { characterId: 'char-b' }, session });
    ok(afterA.payload.room?.cursors?.['dev-a'] === 'cc-a1', 'A 的游标 = cc-a1');
    ok(!afterB.payload.room?.cursors?.['dev-a'], 'B 的游标没有被 A 污染', JSON.stringify(afterB.payload.room?.cursors));

    // sync 也按角色走：A 只回 A 的记录，B 只回 B 的。
    const syncA = await bridge.onAction({ action: 'sync', payload: { characterId: 'char-a' }, session });
    const syncB = await bridge.onAction({ action: 'sync', payload: { characterId: 'char-b' }, session });
    ok(syncA.payload.records.map((item) => item.id).join(',') === 'cc-a1', 'sync A 只回 A 的记录', JSON.stringify(syncA.payload.records.map((i) => i.id)));
    ok(syncB.payload.records.map((item) => item.id).join(',') === 'cc-b1', 'sync B 只回 B 的记录', JSON.stringify(syncB.payload.records.map((i) => i.id)));
    ok(syncA.payload.records[0]?.characterId === 'char-a' && syncB.payload.records[0]?.characterId === 'char-b',
      '旧数据（记录里没有 characterId）按目录补上角色 id（已配对设备不用重配）');
  }

} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures) {
  console.error(`\n✗ test-mobile-chat 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-mobile-chat 通过（来源/幂等/钩子/parts/wait/steer/queue/queued/广播/sync/status/ack/错误码）');
