#!/usr/bin/env node
/**
 * P57-R13：手机端回话节奏（不抢话）。
 *
 * 钉住：
 * 1. 配置：`mobile.replyWindowMs` 默认 3000、钳 1000–10000；
 * 2. `src/mobile/pacing.js`：每条重置窗口、窗口到合并成一轮（正文「共 N 条」）、
 *    条数/字数超上限立即 flush、每轮最多一张图、按设备隔离、幂等键、失败不缓存；
 * 3. `mobile-chat`：flush 走同一个 `sendOwner`；主循环关 → CONSOLE_MAIN_OFF 映射；
 *    `status.pacing` 由服务端给；她正在回时 delivery=steer（sendOwner 自己 steer，不另排队）；
 * 4. QQ 不在回话节奏链路上（源码静态检查）。
 *
 * 不启动 DSH/QQ/网关；临时目录只用 %TEMP%/genzai-*。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PACING_ACK_LIMIT, PACING_ACK_TTL_MS, PACING_CONTINUE_HINT, PACING_DEFAULT_WINDOW_MS,
  PACING_MAX_CHARS, PACING_MAX_MESSAGES, PACING_MAX_WINDOW_MS, PACING_MIN_WINDOW_MS,
  createPacingBuffer, mergePacedText, normalizeReplyWindowMs,
} from '../src/mobile/pacing.js';
import { createMobileChatBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';

let passed = 0;
let failed = 0;
function ok(condition, label, extra = '') {
  if (condition) { passed += 1; console.log(`✓ ${label}`); }
  else { failed += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const roots = [];
function tempRoot(tag = 'pacing') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-pacing-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

/** 假时钟 + 假定时器：advance 时按到期顺序触发，并让 async flush 落定。 */
function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => t,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { at: t + Math.max(0, Number(ms) || 0), fn });
      return seq;
    },
    clearTimeout(handle) { timers.delete(handle); },
    async advance(ms) {
      const target = t + ms;
      for (;;) {
        let pick = null;
        for (const [key, timer] of timers) {
          if (timer.at > target) continue;
          if (!pick || timer.at < pick.timer.at) pick = { key, timer };
        }
        if (!pick) break;
        timers.delete(pick.key);
        t = Math.max(t, pick.timer.at);
        pick.timer.fn();
        await settle();
      }
      t = target;
    },
    pending: () => timers.size,
  };
}

function makePacing({ clock, onFlush, ...rest } = {}) {
  return createPacingBuffer({
    replyWindowMs: 3000,
    now: (clock || fakeClock()).now,
    setTimeout: clock?.setTimeout,
    clearTimeout: clock?.clearTimeout,
    onFlush,
    ...rest,
  });
}

const windowOf = (clock) => ({
  now: clock.now,
  setTimeout: clock.setTimeout,
  clearTimeout: clock.clearTimeout,
});

try {
  // ── A. 配置钳制 ───────────────────────────────────────────────────────
  eq(PACING_DEFAULT_WINDOW_MS, 3000, 'R13：默认静默窗 3000ms');
  eq(PACING_MIN_WINDOW_MS, 1000, 'R13：最小 1000ms');
  eq(PACING_MAX_WINDOW_MS, 10000, 'R13：最大 10000ms');
  eq(PACING_MAX_MESSAGES, 8, 'R13：单轮最多 8 条');
  eq(PACING_MAX_CHARS, 4000, 'R13：单轮最多 4000 字');
  ok(PACING_ACK_TTL_MS >= 60_000 && PACING_ACK_LIMIT >= 100, 'R13：幂等缓存有 TTL/上限');
  eq(normalizeReplyWindowMs(undefined), 3000, 'R13：缺省 3000');
  eq(normalizeReplyWindowMs(null), 3000, 'R13：null 回默认');
  eq(normalizeReplyWindowMs('2500'), 2500, 'R13：字符串转数字');
  eq(normalizeReplyWindowMs(1), 1000, 'R13：低于下限钳到 1000');
  eq(normalizeReplyWindowMs(99999), 10000, 'R13：高于上限钳到 10000');
  eq(normalizeReplyWindowMs(NaN), 3000, 'R13：非法值回默认');
  eq(normalizeReplyWindowMs(1000), 1000, 'R13：边界 1000');
  eq(normalizeReplyWindowMs(10000), 10000, 'R13：边界 10000');
  ok(PACING_CONTINUE_HINT.includes('在听') && PACING_CONTINUE_HINT.includes('home_subsystem(wait)'),
    'R13：继续听提示包含「在听」+ wait');

  // ── B. 合并正文 ───────────────────────────────────────────────────────
  {
    const one = mergePacedText([{ text: '  在吗  ' }]);
    eq(one.text, '在吗', '合并：单条去首尾空白');
    eq(one.count, 1, '合并：单条 count=1');
    eq(one.chars, 2, '合并：单条 chars');
    const multi = mergePacedText([{ text: '第一句' }, { text: '第二句' }]);
    ok(multi.text.startsWith('【主人连着说了 2 条】') && !multi.text.includes('共 2 条'),
      '合并：头写「连着说了 N 条」且不重复计数');
    ok(multi.text.includes('第一句') && multi.text.includes('第二句'), '合并：正文保留每一条');
    eq(multi.count, 2, '合并：count=2');
    const three = mergePacedText([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    ok(three.text.startsWith('【主人连着说了 3 条】') && three.text.includes('a\n\nb\n\nc'), '合并：三条用空行分隔');
    ok(!three.text.includes('共 3 条'), '合并：三条头也不重复计数');
    eq(three.chars, Array.from(three.text).length, '合并：chars 是码点数');
    eq(mergePacedText([]).count, 0, '合并：空数组 count=0');
    eq(mergePacedText([{ text: '   ' }, { text: '' }]).count, 0, '合并：全空白视为空');
    eq(mergePacedText([{ text: 'x' }, { text: '  ' }]).count, 1, '合并：空白条被丢弃');
    ok(!mergePacedText([{ text: 'a' }, { text: 'b' }]).text.includes('【主人连着说了 1 条'), '合并：单条不加头');
    ok(mergePacedText([{ text: 'a' }, { text: 'b' }]).text.startsWith('【主人连着说了 2 条'), '合并：多条加头');
  }

  // ── C. 每条重置窗口 + 到点合并成一轮 ─────────────────────────────────
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'rec-1' }, delivery: { mode: 'wait' } }; } });
    const first = await pacing.note({ deviceId: 'dev-a', clientId: 'c1', text: '第一句' });
    eq(first.ok, true, '窗口：第一条接受');
    eq(first.buffered, true, '窗口：第一条进入缓冲');
    eq(first.count, 1, '窗口：count=1');
    await clock.advance(2000);
    eq(flushes.length, 0, '窗口：未到点不 flush');
    const second = await pacing.note({ deviceId: 'dev-a', clientId: 'c2', text: '第二句' });
    eq(second.buffered, true, '窗口：第二条仍在缓冲');
    eq(second.count, 2, '窗口：count=2');
    await clock.advance(2000);
    eq(flushes.length, 0, '窗口：新消息把窗口重置（2+2 秒还没到）');
    await clock.advance(1000);
    eq(flushes.length, 1, '窗口：静默到点合并 flush 一次');
    eq(flushes[0].count, 2, '窗口：一轮合并 2 条');
    ok(flushes[0].text.includes('【主人连着说了 2 条】'), '窗口：合并正文写「连着说了 N 条」');
    ok(flushes[0].clientIds.join(',') === 'c1,c2', '窗口：一轮带全部 clientId');
    eq(flushes[0].image, null, '窗口：没有图时 image=null');
    eq(pacing.stateFor('dev-a').buffering, false, '窗口：flush 后不再是缓冲态');
    eq(pacing.snapshot().bufferedMessages, 0, '窗口：flush 后缓冲清空');
  }

  // ── D. 按设备隔离 ─────────────────────────────────────────────────────
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: `rec-${round.deviceId}` }, delivery: { mode: 'wait' } }; } });
    await pacing.note({ deviceId: 'dev-a', clientId: 'a1', text: 'A 的话' });
    await pacing.note({ deviceId: 'dev-b', clientId: 'b1', text: 'B 的话' });
    eq(pacing.stateFor('dev-a').count, 1, '多设备：A 缓冲 1 条');
    eq(pacing.stateFor('dev-b').count, 1, '多设备：B 缓冲 1 条');
    eq(pacing.snapshot().devices.length, 2, '多设备：两个设备各自缓冲');
    await clock.advance(3000);
    eq(flushes.length, 2, '多设备：两个设备各自 flush');
    ok(flushes.every((round) => round.count === 1), '多设备：不跨设备合并');
    const devs = flushes.map((round) => round.deviceId).sort();
    ok(devs[0] === 'dev-a' && devs[1] === 'dev-b', '多设备：deviceId 正确');
  }

  // ── E. 条数/字数超上限立即 flush ─────────────────────────────────────
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'r' }, delivery: { mode: 'wait' } }; } });
    for (let i = 1; i <= 9; i += 1) {
      const result = await pacing.note({ deviceId: 'dev-a', clientId: `m${i}`, text: `第 ${i} 条` });
      if (i < 9) eq(result.buffered, true, `上限：第 ${i} 条仍缓冲`);
      else eq(result.flushed, true, '上限：第 9 条（超过 8 条）立即 flush');
    }
    eq(flushes.length, 1, '上限：条数超限只 flush 一次');
    eq(flushes[0].count, 9, '上限：一轮 9 条');
    eq(pacing.stateFor('dev-a').buffering, false, '上限：立即 flush 后无缓冲');
  }
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'r' }, delivery: { mode: 'wait' } }; } });
    await pacing.note({ deviceId: 'dev-a', clientId: 'x1', text: '字'.repeat(2500) });
    const over = await pacing.note({ deviceId: 'dev-a', clientId: 'x2', text: '字'.repeat(1600) });
    eq(over.flushed, true, '上限：字数超过 4000 立即 flush');
    eq(flushes.length, 1, '上限：字数超限 flush 一次');
    eq(flushes[0].count, 2, '上限：字数超限合并 2 条');
    ok(!pacing.stateFor('dev-a').buffering, '上限：字数超限后清空');
  }

  // ── F. 每轮最多一张图 ─────────────────────────────────────────────────
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'r' }, delivery: { mode: 'wait' } }; } });
    const imageA = { id: 'img-a', mime: 'image/png', bytes: 10 };
    const imageB = { id: 'img-b', mime: 'image/png', bytes: 20 };
    await pacing.note({ deviceId: 'dev-a', clientId: 'i1', text: '图一', image: imageA });
    const second = await pacing.note({ deviceId: 'dev-a', clientId: 'i2', text: '图二', image: imageB });
    eq(flushes.length, 1, '图片：第二条带图消息先 flush 上一轮');
    ok(flushes[0].image?.id === 'img-a', '图片：上一轮带第一张图');
    eq(second.buffered, true, '图片：新图进入新一轮');
    eq(pacing.stateFor('dev-a').count, 1, '图片：新一轮只有一条');
  }

  // ── G. 幂等键 ─────────────────────────────────────────────────────────
  {
    const clock = fakeClock();
    let calls = 0;
    const pacing = makePacing({ clock, onFlush: async () => { calls += 1; return { ok: true, message: { id: 'rec-1' }, delivery: { mode: 'wait' } }; } });
    await pacing.note({ deviceId: 'dev-a', clientId: 'dup', text: '同一句' });
    const beforeFlush = await pacing.note({ deviceId: 'dev-a', clientId: 'dup', text: '同一句' });
    eq(beforeFlush.duplicate, true, '幂等：缓冲中重复 clientId 回 duplicate');
    eq(beforeFlush.buffered, true, '幂等：缓冲中重复不再入队');
    await clock.advance(3000);
    eq(calls, 1, '幂等：只 flush 一次');
    const afterFlush = await pacing.note({ deviceId: 'dev-a', clientId: 'dup', text: '同一句' });
    eq(afterFlush.duplicate, true, '幂等：flush 后重复 clientId 回 duplicate');
    eq(afterFlush.buffered, false, '幂等：flush 后 duplicate 不再缓冲');
    eq(afterFlush.ack?.message?.id, 'rec-1', '幂等：duplicate 带第一次的结果');
    eq(calls, 1, '幂等：重复不触发第二次 sendOwner');
    ok(pacing.ackFor('dev-a', 'dup') !== null, '幂等：ackFor 能查到缓存');
    ok(pacing.ackFor('dev-a', 'nope') === null, '幂等：没发过的 clientId 无缓存');
    const otherDevice = await pacing.note({ deviceId: 'dev-b', clientId: 'dup', text: '同一句' });
    eq(otherDevice.buffered, true, '幂等：clientId 按设备隔离（另一台仍是新消息）');
  }

  // ── H. 失败不缓存 ─────────────────────────────────────────────────────
  {
    const clock = fakeClock();
    let calls = 0;
    let mode = 'fail';
    const pacing = makePacing({ clock, onFlush: async () => {
      calls += 1;
      if (mode === 'fail') return { ok: false, code: 'CONSOLE_MAIN_OFF', error: '主循环关着', hint: '先开主循环' };
      return { ok: true, message: { id: 'rec-2' }, delivery: { mode: 'wait' } };
    } });
    await pacing.note({ deviceId: 'dev-a', clientId: 'retry-1', text: '重试我' });
    const flushed = await pacing.flush('dev-a', 'manual');
    eq(flushed.ok, false, '失败：flush 返回失败');
    eq(flushed.code, 'CONSOLE_MAIN_OFF', '失败：保留错误码');
    eq(pacing.ackFor('dev-a', 'retry-1'), null, '失败：不缓存失败结果');
    await pacing.note({ deviceId: 'dev-a', clientId: 'retry-1', text: '重试我' });
    mode = 'ok';
    await clock.advance(3000);
    eq(calls, 2, '失败：同一 clientId 重试会再发一次');
    ok(pacing.ackFor('dev-a', 'retry-1') !== null, '失败：成功后才有缓存');
  }

  // ── I. 立即发（replyWindowMs: 0）与 flushAll/dispose ─────────────────
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, replyWindowMs: 0, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'r' }, delivery: { mode: 'wait' } }; } });
    const immediate = await pacing.note({ deviceId: 'dev-a', clientId: 'now', text: '马上发' });
    eq(immediate.flushed, true, '立即发：窗口 0 直接 flush');
    eq(flushes.length, 1, '立即发：一次 sendOwner');
  }
  {
    const clock = fakeClock();
    const flushes = [];
    const pacing = makePacing({ clock, onFlush: async (round) => { flushes.push(round); return { ok: true, message: { id: 'r' }, delivery: { mode: 'wait' } }; } });
    await pacing.note({ deviceId: 'dev-a', clientId: 'f1', text: 'a' });
    await pacing.note({ deviceId: 'dev-b', clientId: 'f2', text: 'b' });
    const all = await pacing.flushAll('dispose');
    eq(all.length, 2, 'flushAll：两台设备各一次');
    eq(flushes.length, 2, 'flushAll：onFlush 两次');
    pacing.dispose();
    const after = await pacing.note({ deviceId: 'dev-a', clientId: 'after', text: 'x' });
    eq(after.ok, false, 'dispose 后不再接受');
  }

  // ── J. mobile-chat 接线：缓冲 → 合并 → sendOwner → 扇出 ───────────────
  {
    const clock = fakeClock();
    const dir = tempRoot('bridge');
    const calls = [];
    const broadcasts = [];
    const state = { running: true, starting: false, waiting: true, turnActive: false };
    const consoleChat = {
      async sendOwner(text, options) {
        calls.push({ text, options });
        return {
          ok: true,
          message: { id: `rec-${calls.length}`, at: new Date(clock.now()).toISOString(), role: 'owner', text, source: 'mobile', deviceId: options.deviceId, clientId: options.idemKey },
          delivery: { mode: state.turnActive ? 'steer' : 'wait' },
        };
      },
    };
    const bridge = createMobileChatBridge({
      consoleChat,
      supervisor: { consoleState: () => ({ ...state }) },
      store: { readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }) },
      service: { onlineDevices: () => ['dev-a'], broadcast: async (payload) => { broadcasts.push(payload); return { ok: true }; } },
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir }),
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog: () => ({ messages: [], total: 0 }),
      log: () => {},
      now: () => clock.now,
      ...windowOf(clock),
      replyWindowMs: 3000,
    });
    const session = { deviceId: 'dev-a' };
    const r1 = await bridge.onAction({ action: 'send', payload: { text: '第一句', clientId: 'k1' }, session });
    eq(r1.ok, true, '桥：第一条回 ok');
    eq(r1.payload.delivery?.mode, 'buffered', '桥：第一条回 buffered（她在听）');
    eq(r1.payload.pacing?.buffering, true, '桥：回执带服务端 pacing');
    eq(calls.length, 0, '桥：窗口内不调用 sendOwner');
    const r2 = await bridge.onAction({ action: 'send', payload: { text: '第二句', clientId: 'k2' }, session });
    eq(r2.payload.delivery?.count, 2, '桥：第二条回 buffered count=2');
    await clock.advance(3000);
    eq(calls.length, 1, '桥：窗口到只调用一次 sendOwner');
    ok(calls[0].text.includes('【主人连着说了 2 条】') && calls[0].text.includes('第一句') && calls[0].text.includes('第二句'),
      '桥：sendOwner 收到合并正文');
    eq(calls[0].options.source, 'mobile', '桥：来源 mobile');
    eq(calls[0].options.deviceId, 'dev-a', '桥：设备 id 来自会话');
    eq(calls[0].options.idemKey, 'k1', '桥：幂等键取第一条 clientId');
    ok(String(calls[0].options.pacingHint || '').includes('在听'), '桥：合并轮带「继续听」提示');
    ok(!broadcasts.some((item) => item.action === 'record'),
      '桥：合并记录不再二次广播（P59-R8 单一出口在 sendOwner）');
    const flushed = broadcasts.find((item) => item.action === 'pacing' && item.phase === 'flushed');
    ok(Boolean(flushed), '桥：扇出 pacing flushed');
    eq(flushed.count, 2, '桥：pacing flushed 带条数');
    ok(!JSON.stringify(flushed).includes('第一句'), '桥：pacing 扇出不含正文');
    eq(calls[0].options.image, undefined, '桥：纯文字不带 image');

    // 重试同一 clientId：不重复发。
    const dup = await bridge.onAction({ action: 'send', payload: { text: '第一句', clientId: 'k1' }, session });
    eq(dup.ok, true, '桥：重试同 clientId 回 ok');
    eq(dup.payload.message?.id, 'rec-1', '桥：重试回第一次的记录');
    eq(calls.length, 1, '桥：重试不再调用 sendOwner');

    // 她正在回 → delivery=steer（sendOwner 内部 steer，不另排队）。
    state.turnActive = true;
    await bridge.onAction({ action: 'send', payload: { text: '插一句', clientId: 'k3' }, session });
    await clock.advance(3000);
    eq(calls.length, 2, '桥：插话也走同一个 sendOwner');
    eq(calls[1].options.idemKey, 'k3', '桥：插话幂等键');
    eq(calls[1].text, '插一句', '桥：单条不合并正文');
    ok(String(calls[1].options.pacingHint || '').includes('在听'), '桥：单条也带「可以选择继续听」提示');
    ok(String(calls[1].options.pacingHint || '').includes('home_subsystem(wait)'), '桥：单条提示含 wait 用法');
    eq(broadcasts.filter((item) => item.action === 'pacing' && item.phase === 'flushed').length, 2, '桥：插话后再次扇出 flushed');

    // 主循环关：立刻 CONSOLE_MAIN_OFF，不缓冲。
    state.running = false;
    const off = await bridge.onAction({ action: 'send', payload: { text: '关着', clientId: 'k-off' }, session });
    eq(off.ok, false, '桥：主循环关回失败');
    eq(off.code, 'MOBILE_MAIN_OFF', '桥：主循环关 → MOBILE_MAIN_OFF');
    ok(/开关/.test(off.hint), '桥：MOBILE_MAIN_OFF 带可操作 hint');
    eq(calls.length, 2, '桥：主循环关不调用 sendOwner');
    state.running = true;

    // status 带 pacing（服务端说了算）。
    const status = await bridge.onAction({ action: 'status', payload: {}, session });
    eq(status.ok, true, '桥：status ok');
    eq(status.payload.pacing.buffering, false, '桥：status 报告不在缓冲');
    eq(status.payload.pacing.replyWindowMs, 3000, '桥：status 带窗口长度');
    eq(status.payload.replyWindowMs, 3000, '桥：status 顶层也带窗口长度');

    await bridge.dispose();
  }

  // ── K. mobile-chat 超上限立即发 + 失败广播 ───────────────────────────
  {
    const clock = fakeClock();
    const dir = tempRoot('bridge-limit');
    const calls = [];
    const broadcasts = [];
    const state = { running: true, starting: false, turnActive: false };
    const consoleChat = {
      async sendOwner(text, options) {
        calls.push({ text, options });
        return { ok: true, message: { id: `rec-${calls.length}`, text, source: 'mobile', deviceId: options.deviceId, clientId: options.idemKey }, delivery: { mode: 'wait' } };
      },
    };
    const bridge = createMobileChatBridge({
      consoleChat,
      supervisor: { consoleState: () => ({ ...state }) },
      store: { readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: 'A', state: 'active' }] }) },
      service: { onlineDevices: () => ['dev-a'], broadcast: async (payload) => { broadcasts.push(payload); return { ok: true }; } },
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir }),
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog: () => ({ messages: [], total: 0 }),
      log: () => {},
      now: () => clock.now,
      ...windowOf(clock),
      replyWindowMs: 3000,
    });
    const session = { deviceId: 'dev-a' };
    for (let i = 1; i <= 8; i += 1) await bridge.onAction({ action: 'send', payload: { text: `第${i}条`, clientId: `l${i}` }, session });
    eq(calls.length, 0, '桥上限：8 条仍在缓冲');
    const ninth = await bridge.onAction({ action: 'send', payload: { text: '第9条', clientId: 'l9' }, session });
    eq(ninth.payload.delivery?.mode, 'wait', '桥上限：第 9 条立即发出');
    eq(calls.length, 1, '桥上限：立即 flush 一次');
    eq(calls[0].options.idemKey, 'l1', '桥上限：幂等键第一条');
    await bridge.dispose();
  }

  // ── L. QQ 不在回话节奏链路上 ─────────────────────────────────────────
  {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const bridgeFile = fs.readFileSync(path.join(root, 'src', 'bridge.js'), 'utf8');
    const qqRoute = fs.readFileSync(path.join(root, 'src', 'bridge', 'routes', 'console.js'), 'utf8');
    const pacingFile = fs.readFileSync(path.join(root, 'src', 'mobile', 'pacing.js'), 'utf8');
    ok(!bridgeFile.includes("mobile/pacing.js"), 'QQ：桥接不 import 手机节奏模块');
    ok(!qqRoute.includes('pacing'), 'QQ：控制台路由不引用节奏模块');
    ok(pacingFile.includes('QQ 不进这条链路'), '节奏模块注明 QQ 不走');
    const chatFile = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'mobile-chat.js'), 'utf8');
    ok(chatFile.includes("from '../../../src/mobile/pacing.js'"), '接线：mobile-chat 引入 pacing');
    ok(!fs.existsSync(path.join(root, 'src', 'qq-pacing.js')), 'QQ：没有新增 qq 节奏模块');
  }
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failed) {
  console.error(`\n✗ test-mobile-pacing 失败 ${failed} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✓ test-mobile-pacing 通过（${passed} 断言：配置/合并/重置/上限/图片/幂等/失败/多设备/接线/QQ）`);
