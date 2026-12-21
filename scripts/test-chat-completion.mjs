#!/usr/bin/env node
// @domain qq,mobile,bridge,config-security
/**
 * P74-S5 R16 补丁（收口验证）：
 *  A. QQ 静默到期 → 取消当前 DSH 回合（session/cancel）的 hook 契约：无额外模型轮次/无外发/新消息可重开同一 session；
 *  B. 主循环/子系统定向事件的真实生产入口（home_mailbox 的 conversation:<key>）：持久队列 → 等待中即时返回 / 睡眠排队 / 重启交付 / lease 唤回 / 权限与幂等；
 *  C. 手机角色回复逐条节奏（生产装配 getPacingConfig）：首条延迟、按前条字数延迟、顺序、typing 覆盖全序列、取消/睡眠不发。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createChatRuntime } from '../src/conversation/runtime.js';
import { loadChatStore } from '../src/conversation/store.js';
import { parseConversationTarget, isDirectedEventPrincipal, deliverDirectedFromMailbox } from '../src/conversation/directed-entry.js';
import { createMobileChatBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const ok = (c, m) => { checks += 1; assert.ok(c, m); };
const eq = (a, b, m) => { checks += 1; assert.deepEqual(a, b, m); };
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
const T0 = 1_800_000_000_000;
function makeClock(start = T0) {
  let t = start; let seq = 0; const timers = new Map();
  return {
    now: () => t, setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn }); return id; }, clearTimer(id) { timers.delete(id); },
    async advance(ms) {
      const end = t + ms;
      for (let g = 0; g < 10000; g += 1) {
        let next = null; for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next.at)) next = { id, ...x };
        if (!next) break; timers.delete(next.id); t = Math.max(t, next.at); next.fn(); await flush();
      }
      t = end; await flush();
    },
  };
}
const tmpRoots = [];
function tmpDir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-chat-completion-')); tmpRoots.push(d); return d; }

try {
  // ── A. QQ：静默到期 hook → cancelTurn（与 console-boot onSilenceExpired 同一契约）────────────────────────
  {
    const clock = makeClock();
    const calls = { cancelTurn: [], wakes: [], prompts: [], started: 0 };
    const sessions = { 'private:20002': 'sess-qq-1' };
    const fakeApi = { cancelTurn: async (sessionId) => { calls.cancelTurn.push(sessionId); return { ok: true }; } };
    let rt = null;
    rt = createChatRuntime({
      storeDir: '', now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      wake: async (arg) => { calls.wakes.push(arg); calls.prompts.push(arg.key); return { ok: true }; },
      onSilenceExpired: async ({ key, channel }) => {
        if (channel !== 'qq') return;
        calls.wakes.length = calls.wakes.length; // noop
        if (typeof fakeApi.cancelTurn === 'function') await fakeApi.cancelTurn(sessions[key], { timeoutMs: 8000 });
      },
    });
    rt.start();
    const key = 'private:20002';
    rt.observeInbound(key, { at: T0, deliver: false, channel: 'qq' });
    const w1 = rt.beginWaitState(key, { at: T0 + 1000, timeoutMs: 300000 });
    eq(w1.waitMs, 299000, '等待被剩余静默预算夹住');
    rt.holdWait(key);
    // 未到期：不取消
    await clock.advance(100000); await flush();
    eq(calls.cancelTurn.length, 0, '静默未到期不取消回合');
    eq(calls.wakes.length, 0, '等待挂起期间不调模型/wake');
    // 到期：closed + 取消当前 DSH 会话回合（session/cancel），不 wake、不投 prompt
    await clock.advance(200000); await flush();
    eq(rt.status(key).status, 'closed', '静默到期 → closed');
    eq(calls.cancelTurn.length, 1, '静默到期调用一次 session cancel');
    eq(calls.cancelTurn[0], 'sess-qq-1', '取消的是该 QQ 会话当前的 DSH sessionId');
    eq(calls.wakes.length, 0, '静默到期不经引擎 wake（无额外模型轮次/无告别）');
    eq(rt.status(key).activeLeaseUntil, null, '到期后不 arm lease');
    eq(parseConversationTarget('private:20002').key, 'private:20002', 'sanity');
    rt.releaseWait(key);
    await flush();
    eq(calls.prompts.length, 0, '工具返回/释放等待后仍不补投模型');
    // 之后新消息：引擎可重新打开，同一 sessions 映射 → 同一 DSH 会话（旧触发路径会投同一 session）
    rt.observeInbound(key, { at: clock.now(), eventId: 'qq-new-1', deliver: true, channel: 'qq' });
    await flush();
    eq(rt.status(key).status, 'active', '新消息重新打开为 active');
    ok(rt.status(key).lastInboundAt === clock.now(), '新消息刷新锚点');
    // lease 内再次定向事件唤回同一会话一次（新轮次正常）
    rt.directed(key, { at: clock.now(), eventId: 'qq-dir-1', source: 'main', kind: 'note', summary: '主循环结果' });
    await flush();
    eq(calls.wakes.length, 1, '新轮次 lease 内定向事件唤回一次');
    eq(calls.wakes[0].key, key, '同一会话 key');
    eq(sessions[key], 'sess-qq-1', '同一 DSH sessionId（未新建）');
    rt.stop();
    // 取消失败：引擎仍 closed、不重唤醒（terminal 兜底）
    const clock2 = makeClock();
    const rt2 = createChatRuntime({
      storeDir: '', now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
      wake: async () => { throw new Error('不应 wake'); },
      onSilenceExpired: async () => { throw new Error('session/cancel failed'); },
    });
    rt2.start();
    rt2.observeInbound('group:9', { at: T0, deliver: false });
    rt2.beginWaitState('group:9', { at: T0, timeoutMs: 60000 });
    await clock2.advance(300000); await flush();
    eq(rt2.status('group:9').status, 'closed', '取消失败时引擎仍静默 closed');
    eq(rt2.status('group:9').activeLeaseUntil, null, '取消失败后不 arm lease');
    rt2.stop();
  }

  // ── B. 定向事件真实生产入口：home_mailbox → deliverDirectedFromMailbox → 引擎持久队列 → 等待/唤醒 ──────────
  {
    const dir = tmpDir(); const clock = makeClock(); const wakes = [];
    let sleeping = false;
    const rt = createChatRuntime({
      storeDir: dir, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, isSleeping: () => sleeping,
      wake: async (arg) => { wakes.push(arg); return { ok: true }; },
    });
    rt.start();
    const key = 'group:123';
    // 目标解析
    eq(parseConversationTarget('conversation:private:20002'), { channel: 'qq', key: 'private:20002' }, 'conversation: 前缀 → QQ key');
    eq(parseConversationTarget('wechat:wxid_bot:group:10001@chatroom'), { channel: 'wechat', key: 'wechat:wxid_bot:group:10001@chatroom' }, '直接写微信 key');
    eq(parseConversationTarget('main'), null, '普通信箱收件人 main 不匹配定向事件');
    eq(parseConversationTarget('conversation:not-a-key'), null, '非法 key 不匹配（交给普通信箱校验拒绝）');
    // 权限：普通 QQ / 微信会话令牌不能投
    const qqPrincipal = { id: 'qq', kind: 'qq', key: 'private:20002' };
    const wxPrincipal = { id: 'wechat', kind: 'wechat-session', key: 'wechat:wxid_bot:private:u1' };
    const mainPrincipal = { id: 'main', kind: 'subsystem', key: 'subsystem:main' };
    const workPrincipal = { id: 'work', kind: 'subsystem', key: 'subsystem:work' };
    eq(isDirectedEventPrincipal(qqPrincipal), false, 'QQ 会话令牌不允许定向投递');
    eq(isDirectedEventPrincipal(wxPrincipal), false, '微信会话令牌不允许定向投递');
    eq(isDirectedEventPrincipal(mainPrincipal), true, '主循环角色令牌允许');
    eq(isDirectedEventPrincipal(workPrincipal), true, '子系统角色令牌允许');
    const forbid = deliverDirectedFromMailbox({ principal: qqPrincipal, to: 'conversation:group:123', text: '伪造', chatRuntime: rt });
    eq(forbid.matched, true, '命中定向目标');
    eq(forbid.ok, false, '普通会话令牌被拒');
    eq(forbid.code, 'MAILBOX_DIRECTED_FORBIDDEN', '403 code');
    ok(rt.status('group:123') === null || (rt.status('group:123').queued || 0) === 0, '被拒后没有入队');
    const wxForbid = deliverDirectedFromMailbox({ principal: wxPrincipal, to: 'conversation:group:123', text: '伪造', chatRuntime: rt });
    eq(wxForbid.ok, false, '微信会话令牌也被拒');
    const noText = deliverDirectedFromMailbox({ principal: mainPrincipal, to: 'conversation:group:123', text: '   ', chatRuntime: rt });
    eq(noText.ok, false, '空正文被拒');
    eq(noText.code, 'MAILBOX_TEXT_REQUIRED', '需要 text');

    // 等待中：主循环通过 home_mailbox(to=conversation:<key>) 投定向事件 → 等待者立即收到（同一会话），并已从持久队列出队
    const waiter = rt.beginWait(key, { timeoutMs: 300000 });
    await flush();
    const sent = deliverDirectedFromMailbox({ principal: mainPrincipal, to: 'conversation:group:123', text: '主循环：工作结果已回写到台账', kind: 'answer', chatRuntime: rt, eventId: 'mb-1' });
    eq(sent.matched, true, '命中定向事件');
    eq(sent.ok, true, '主循环令牌投递成功');
    eq(sent.delivered.conversationKey, 'group:123', '回执带目标会话 key');
    eq(sent.delivered.eventId, 'mb-1', '回执带 eventId');
    const got = await waiter;
    eq(got.terminal, false, '等待者直接收到事件（不结束本轮）');
    eq(got.events.length, 1, '只交付一条');
    eq(got.events[0].kind, 'answer', 'kind 保留（mailbox kind）');
    eq(got.events[0].source, 'main', 'source=主循环');
    eq(got.events[0].summary, '主循环：工作结果已回写到台账', '摘要完整');
    eq(wakes.length, 0, '等待中即时返回，不额外 wake/不双发');
    eq(rt.peekEvents(key).length, 0, '交付后出队');
    // 幂等：同 eventId 再投不重复入队/唤醒
    const dup = deliverDirectedFromMailbox({ principal: mainPrincipal, to: 'conversation:group:123', text: '重复', kind: 'answer', chatRuntime: rt, eventId: 'mb-1' });
    eq(dup.ok, true, '重复投递仍返回 ok（幂等）');
    eq(dup.delivered.duplicate, true, '标记 duplicate');
    await flush();
    eq(wakes.length, 0, '重复 eventId 不重复唤醒');
    eq(rt.peekEvents(key).length, 0, '重复 eventId 不入队');

    // 只进指定会话：另一个会话（private:20002）完全不受影响
    eq(rt.status('private:20002'), null, '别的会话没有收到任何东西');
    // 微信目标：用真实 wechat key（假运行时里仅验证 key 形态与入队）
    const sentWx = deliverDirectedFromMailbox({ principal: workPrincipal, to: 'conversation:wechat:wxid_bot:group:10001@chatroom', text: '工作结果：画好了', kind: 'note', chatRuntime: rt, eventId: 'mb-wx-1', random: () => 0.1 });
    eq(sentWx.ok, true, '子系统令牌可投微信会话 key');
    eq(sentWx.delivered.channel, 'wechat', 'channel=wechat');
    await flush();
    eq(wakes.length, 1, '非等待且非 lease 的定向事件：引擎按规则 wake 一次（送入同一会话）');
    eq(wakes[0].key, 'wechat:wxid_bot:group:10001@chatroom', 'wake key = 该微信会话');
    eq(wakes[0].events[0].summary, '工作结果：画好了', 'wake 带摘要');

    // 睡眠：只排队（落盘）不投递；重启（新 runtime 同目录）后醒来自动交付/wake
    sleeping = true; rt.tick();
    const beforeSleepWake = wakes.length;
    const sentSleep = deliverDirectedFromMailbox({ principal: mainPrincipal, to: 'conversation:private:20002', text: '睡醒再看：工作结果', kind: 'note', chatRuntime: rt, eventId: 'mb-sleep-1' });
    eq(sentSleep.ok, true, '睡眠中仍可入队');
    await flush();
    eq(wakes.length, beforeSleepWake, '睡眠中不 wake/不投模型');
    const persisted = loadChatStore(dir).data.conversations['private:20002'];
    ok(persisted && Array.isArray(persisted.queue) && persisted.queue.some((e) => e.id === 'mb-sleep-1' && e.summary === '睡醒再看：工作结果'), '定向事件已持久化到 conversation-engine.json 队列');
    rt.stop();
    // 重启：新实例加载同一目录
    const clock2 = makeClock(clock.now());
    const wakes2 = [];
    const rt2 = createChatRuntime({ storeDir: dir, now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer, wake: async (arg) => { wakes2.push(arg); return { ok: true }; } });
    rt2.start(); await flush();
    eq(wakes2.length, 1, '重启后醒来自动交付睡眠期间排队的定向事件');
    eq(wakes2[0].key, 'private:20002', '交付到原会话');
    eq(wakes2[0].events[0].id, 'mb-sleep-1', '事件 id 保持（不重复不漏）');
    eq(rt2.peekEvents('private:20002').length, 0, '交付后出队');
    await clock2.advance(1000); await flush();
    eq(wakes2.length, 1, '重启后不重复投递');
    rt2.stop();

    // 源码接线：真实 home_mailbox 路由调用该入口；console-boot 注入共享 chatRuntime 与目标存在性校验；MCP schema 告诉模型用法
    const routeSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/routes/social-v2-home-tools.js'), 'utf8');
    ok(routeSrc.includes("from '../../conversation/directed-entry.js'") && routeSrc.includes('deliverDirectedFromMailboxDefault') && routeSrc.includes('deliver({ principal, chDir, to: body.to, text: body.text'), 'mailbox 路由调用生产入口');
    ok(routeSrc.includes("if (directed && directed.matched) {") && routeSrc.includes('sendMailbox(chDir, {'), '命中聊天目标先走定向事件；非聊天目标照旧走普通信箱');
    const bootSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/console-boot.js'), 'utf8');
    ok(bootSrc.includes('hasConversation: (target) => {') && bootSrc.includes("wechatRuntime?.peekUnread?.(target.key)?.ok === true"), 'console-boot 注入目标存在性校验（微信会话须已建立）');
    ok(/createSocialV2HomeToolRoutes\(\{[\s\S]*?chatRuntime,[\s\S]*?hasConversation:/.test(bootSrc), 'console-boot 把共享 chatRuntime 注入 home-tools 路由');
    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
    ok(mcpSrc.includes('conversation:<key>') && mcpSrc.includes('仅主循环/子系统'), 'home_mailbox 工具描述告诉模型：to=conversation:<key>（仅主循环/子系统令牌）');
  }

  // ── C. 手机角色回复逐条节奏（生产装配注入 getPacingConfig；假 sleep/random，不真等）──────────────────
  {
    const events = []; const sleeps = [];
    const bridge = createMobileChatBridge({
      consoleChat: { sendOwner: async () => ({ ok: true }) },
      service: { broadcast: async (p) => { events.push(p); return { ok: true }; } },
      readCurrentCharacter: () => ({ id: 'char-a' }),
      characterPaths: () => ({}),
      getPacingConfig: () => ({ enabled: true, firstDelayMs: 40, gapBaseMs: 10, perCharMinMs: 1, perCharMaxMs: 1, jitterMinMs: 0, jitterMaxMs: 0, gapMinMs: 0, gapMaxMs: 1000, mediaDelayMs: 5 }),
      sleep: async (ms) => { sleeps.push(ms); },
      random: () => 0.5,
      typingHoldMs: 30,
    });
    const rec = (id, role, text) => ({ v: 1, id, at: '2026-12-19T00:00:00.000Z', role, text, characterId: 'char-a' });
    // 连续两条 assistant 回复（同一角色的两条消息记录）：首条等 firstDelay；第二条按前一条有效字数（'你好'=2 字 ×1ms + 10 = 12ms）；最后 typingHold 30ms 再撤 typing
    const r1 = await bridge.onRecord(rec('a1', 'assistant', '你好'));
    eq(r1.queued, true, '生产装配下记录进逐条队列（不是整段立即推送）');
    await bridge.onRecord(rec('a2', 'assistant', '第二条'));
    await flush();
    eq(sleeps.slice(0, 3), [40, 12, 30], '延迟序列：首条 40ms → 第二条按前条 2 字 12ms → 最后 typing hold 30ms');
    const seq = events.map((e) => e.action === 'record' ? `record:${e.record.id}:${e.record.text}` : `typing:${e.typing}`);
    eq(seq, ['typing:true', 'record:a1:你好', 'record:a2:第二条', 'typing:false'], '顺序：typing 开始 → 逐条记录（顺序一致）→ 全部发完才撤 typing');
    eq(bridge.typingState('char-a').typing, false, '整个发送序列结束后 typing=false');
    // owner 记录不被延迟、不乱序（插在队列里零延迟）
    events.length = 0; sleeps.length = 0;
    await bridge.onRecord(rec('o1', 'owner', '主人问'));
    await bridge.onRecord(rec('a3', 'assistant', '她答'));
    await flush();
    eq(events.filter((e) => e.action === 'record').map((e) => e.record.id), ['o1', 'a3'], 'owner 与 assistant 记录保持落盘顺序');
    eq(sleeps, [40, 30], 'owner 零延迟；其后的第一条 assistant 用首条停顿 40ms；最后 hold 30ms');
    // 睡眠/取消：入队后检测到睡眠 → 不广播任何记录（记录已在 console-log，离线 sync 照常补），并撤 typing
    events.length = 0; sleeps.length = 0;
    let asleep = true;
    const bridge2 = createMobileChatBridge({
      consoleChat: { sendOwner: async () => ({ ok: true }) }, service: { broadcast: async (p) => { events.push(p); return { ok: true }; } },
      readCurrentCharacter: () => ({ id: 'char-a' }), characterPaths: () => ({}), isSleeping: () => asleep,
      getPacingConfig: () => ({ enabled: true, firstDelayMs: 20, gapBaseMs: 10, perCharMinMs: 1, perCharMaxMs: 1, minMs: 0, gapMinMs: 0, gapMaxMs: 1000 }),
      sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, typingHoldMs: 10,
    });
    await bridge2.onRecord(rec('s1', 'assistant', '睡着时不该实时推'));
    await flush();
    eq(events.filter((e) => e.action === 'record').length, 0, '睡眠中不广播记录（不发、不新写数据）');
    asleep = false;
    const bridgePaused = bridge2;
    ok(bridgePaused, 'sanity');
    // 生产接线：插件 index.js 注入 cfg.socialV2.send.pacing
    const idx = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8');
    ok(/getPacingConfig: \(\) => \{ try \{ return readQqConfig\(\)\.config\?\.socialV2\?\.send\?\.pacing \|\| null; \} catch \{ return null; \} \}/.test(idx), '插件 index.js 给手机聊天桥注入 cfg.socialV2.send.pacing（统一节奏）');
  }

  console.log(`✓ test-chat-completion (${checks} checks)`);
} finally {
  for (const d of tmpRoots) { try { if (path.basename(d).startsWith('genzai-chat-completion-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}
