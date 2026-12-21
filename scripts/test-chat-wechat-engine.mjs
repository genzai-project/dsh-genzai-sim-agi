#!/usr/bin/env node
// @domain config-security,bridge
/**
 * P74-S5 R14：微信接入统一聊天引擎（mock helper + 假 DSH + 假时钟；不连微信、不真发）。
 * 覆盖：wx_wait_for_messages 工具（令牌/新消息返回+ack/followUp 1→2→超限/定向事件/5 分钟静默 terminal/睡眠只排队醒后交付）、
 *       WeChat runtime 入站同步静默锚点、回合结束 arm lease、定向事件/补发到期唤回同一会话（同一 DSH sessionId、continuation 提示带事件块）、
 *       等待提示文案（不催收尾）、群非 @ 消息不因 lease 额外唤醒。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatRuntime } from '../src/bridge/wechat/runtime.js';
import { createChatRuntime } from '../src/conversation/runtime.js';

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_FRIEND = `wechat:${ACCOUNT}:private:${FRIEND}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;
const T0 = 1_800_000_000_000;

const tmpDirs = []; const helpers = [];
function tmpDir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-chat-wechat-')); tmpDirs.push(d); return d; }
function cleanup() {
  for (const h of helpers) { try { void h.stop(); } catch {} }
  for (const d of tmpDirs) { try { if (path.basename(d).startsWith('genzai-chat-wechat-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

function baseConfig() {
  return {
    ownerQQ: '10001',
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    characterHome: { enabled: true, memoryEnabled: true },
    subsystems: { wechat: { enabled: true, mode: 'ondemand', model: '', effort: '', preset: 'genzai-wechat', contextBudgetTokens: 300000, forceAtTokens: 350000, handoffEnabled: true, maxWakeChars: 60000 } },
    wechat: {
      admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [] },
      group: { requireAt: true, names: ['小助手'], aliases: ['小助'] },
      helper: { autoStart: false, pythonPath: 'python', startTimeoutMs: 15000, healthIntervalMs: 10000, healthTimeoutMs: 1500, restartBackoffMs: 3000, maxRestarts: 3 },
    },
  };
}

function makeFakeDsh() {
  const calls = { create: [], prompt: [], cancelTurn: [], archive: [] };
  const state = { seq: 0, live: new Set() };
  const api = {
    // P74-S5 R16 补丁：DSH session/cancel（静默到期取消当前等待/生成中的回合）
    cancelTurn: async (sessionId, opts) => { calls.cancelTurn.push({ sessionId, opts }); return { ok: true }; },
    workspace: { archiveSession: async (arg) => { calls.archive.push(arg ?? {}); return { result: { ok: true, value: {} } }; } },
    sessions: {
      create: async () => { state.seq += 1; const sessionId = `sess-wx-${state.seq}`; state.live.add(sessionId); calls.create.push(sessionId); return { result: { ok: true, value: { sessionId } } }; },
      rename: async () => ({ result: { ok: true, value: {} } }),
      selectModel: async (arg) => ({ result: { ok: true, value: { selected: { provider: arg.provider, model: arg.model, reasoningEffort: arg.reasoningEffort || 'default' } } } }),
      prompt: async (arg) => { calls.prompt.push(arg); return { result: { ok: true, value: {} } }; },
      list: async () => ({ result: { ok: true, value: { items: [...state.live].map((sessionId) => ({ sessionId, agentPreset: 'genzai-wechat' })) } } }),
    },
    events: { follow: () => {}, forget: () => {}, mux: null },
  };
  return { api, calls, state };
}

async function makeWorld({ turnTimeoutMs = 180000 } = {}) {
  const tmp = tmpDir();
  const cfg = baseConfig();
  const charDir = path.join(tmp, 'characters', 'char-a');
  fs.mkdirSync(charDir, { recursive: true });
  fs.writeFileSync(path.join(charDir, 'profile.json'), JSON.stringify({ version: 1, displayName: '小A', qq: { account: '' }, wechat: { account: ACCOUNT }, bili: { accountControl: false } }), 'utf8');
  const chars = [{ id: 'char-a', name: '小A', dir: charDir }];
  const listCharacters = () => chars;
  const readProfile = (arg) => { const dir = typeof arg === 'string' ? arg : arg?.dir; try { return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { return null; } };
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, includeFixtureMessages: false });
  helpers.push(helper);
  const wechatDir = path.join(tmp, 'wechat'); fs.mkdirSync(wechatDir, { recursive: true });
  fs.writeFileSync(path.join(wechatDir, 'helper.json'), JSON.stringify({ host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid, version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true }, null, 2), { mode: 0o600 });
  const clock = { t: T0 };
  const flags = { sleeping: false };
  const wakes = [];
  const ref = { runtime: null };
  const storeDir = path.join(tmp, 'state', 'chat-engine');
  const chatRuntime = createChatRuntime({
    storeDir, now: () => clock.t, setTimer: () => 0, clearTimer: () => {}, isSleeping: () => flags.sleeping,
    wake: async (arg) => {
      wakes.push(arg);
      const list = (arg.events || []).filter((e) => e.kind !== 'inbound');
      if (!list.length) return { ok: true, delivered: false };
      try { return ref.runtime.notifyDirected(arg.key, 'directed', list); } catch { return { ok: false }; }
    },
    // P74-S5 R16 补丁：静默到期 → 与 console-boot 一致：取消该微信会话当前 DSH 回合（session/cancel）。
    onSilenceExpired: async ({ key, channel }) => {
      if (channel === 'wechat' && ref.runtime) await ref.runtime.cancelChatTurn(key, 'silence');
    },
  });
  const svc = createWechatToolService({
    dataRoot: tmp, getWechatConfig: () => cfg.wechat, chatRuntime,
    chatOps: {
      readUnread: (key) => ref.runtime.peekUnread(key),
      ackDelivered: (key, ids) => ref.runtime.ackWaitDelivered(key, ids),
    },
  });
  const { api, calls, state: dshState } = makeFakeDsh();
  const runtime = createWechatRuntime({
    dataRoot: tmp, stateDir: path.join(tmp, 'state'), getConfig: () => cfg, svc, api,
    listCharacters, readProfile, now: () => clock.t, debounceMs: 1000, turnTimeoutMs,
    ensureWorkspaceFn: async () => 'ws-wechat-1', helperSupervisor: null, log: () => {}, chatRuntime,
  });
  ref.runtime = runtime;
  chatRuntime.start();
  const push = (chatId, over = {}) => {
    const msg = {
      msgId: over.msgId || `m-${chatId}-${Math.random().toString(36).slice(2, 8)}`,
      chatId, chatType: chatId.endsWith('@chatroom') ? 'group' : 'private',
      senderId: over.senderId || (chatId.endsWith('@chatroom') ? FRIEND : chatId),
      senderName: over.senderName || '朋友', text: over.text || '在吗', timestamp: over.timestamp ?? clock.t,
      mentionedMe: over.mentionedMe === true, quotedMe: over.quotedMe === true, quote: over.quote ?? null, media: over.media ?? [], ...over,
    };
    helper.pushMessage(chatId, msg);
    return msg;
  };
  const tokenOf = (text) => (/【会话令牌】(wxs_[A-Za-z0-9_-]+)/.exec(String(text || '')) || [])[1] || '';
  const lastPromptText = () => (calls.prompt.at(-1)?.content?.[0]?.text) || '';
  const endTurn = (sessionId) => {
    runtime.handleSessionEvent(sessionId, { type: 'turn/start', data: { turn: 't' } });
    runtime.handleSessionEvent(sessionId, { type: 'turn/end', data: { turn: 't', reason: 'complete' } });
  };
  return { tmp, cfg, svc, api, calls, dshState, clock, flags, wakes, storeDir, chatRuntime, runtime, helper, push, tokenOf, lastPromptText, endTurn };
}

try {
  const w = await makeWorld();
  const { clock, chatRuntime, runtime, svc, flags } = w;

  // ── A. 入站 → 唤醒提示带等待口径；引擎同步静默锚点 ────────────────────────────────
  w.push(OWNER, { msgId: 'm1', text: '在吗', senderName: '主人' });
  await runtime.tick();
  eq(w.calls.prompt.length, 0, '去抖窗口内不投递');
  clock.t += 1001;
  await runtime.tick();
  eq(w.calls.prompt.length, 1, '去抖到点后首次唤醒已投递');
  const firstPrompt = w.lastPromptText();
  const token = w.tokenOf(firstPrompt);
  ok(token.length > 8, '唤醒提示里带会话令牌');
  ok(firstPrompt.includes('wx_wait_for_messages'), '微信唤醒提示告知等待工具');
  ok(firstPrompt.includes('5 分钟没有新消息会自动静默结束'), '提示 5 分钟静默自动结束');
  ok(firstPrompt.includes('followUpAfterMs'), '提示补发提醒参数');
  ok(!/沉睡前观察|consecutive-wait-limit|shouldSleep/.test(firstPrompt), '不出现旧催收尾口径');
  eq(chatRuntime.status(KEY_OWNER).lastInboundAt, T0, '入站同步到统一引擎（锚点=T0）');
  eq(chatRuntime.status(KEY_OWNER).status, 'active', '引擎 active');
  w.endTurn('sess-wx-1');
  ok((chatRuntime.status(KEY_OWNER).activeLeaseUntil || 0) > clock.t, '回合结束仍有 active lease（静默窗内）');

  // ── B. wx_wait_for_messages：令牌校验 / 短等 timedOut 非 terminal / 新消息返回并 ack ────────
  {
    const bad = await svc.callTool({ name: 'wx_wait_for_messages', token: 'wxs_invalid_token', args: {} });
    eq(bad.ok, false, '无效会话令牌被拒');
    eq(bad.code, 'WECHAT_TOKEN_INVALID', '无效令牌 code');
  }
  // 先让模型进入等待（短等 2000ms）
  {
    const p = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 2000 } });
    await flush();
    clock.t += 2000;
    chatRuntime.tick();
    const r = await p;
    eq(r.ok, true, '短等工具返回 ok');
    eq(r.terminal, false, '短等非 terminal');
    eq(r.timedOut, true, '短等 timedOut');
    ok(/剩余约 \d+ 秒/.test(r.hint), '提示剩余静默预算');
    ok(r.remainingSilenceMs > 250000, '告知剩余静默毫秒');
    eq(chatRuntime.status(KEY_OWNER).status, 'active', '短等后仍 active');
  }
  // 等待中新消息：即时返回完整消息并 ack（unread 清空；不重复给）
  {
    const p = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 300000 } });
    await flush();
    clock.t += 5000;
    w.push(OWNER, { msgId: 'm2', text: '还有一件事', senderName: '主人' });
    await runtime.tick(); // ingest → 统一引擎 inbound → 等待者 resolve
    const r = await flush().then(() => p);
    eq(r.ok, true, '等待中新消息返回 ok');
    eq(r.terminal, false, '新消息非 terminal');
    eq(r.newMessages.length, 1, '交付等待期间的新消息 1 条');
    eq(r.newMessages[0].text, '还有一件事', '消息正文完整');
    eq(r.newMessages[0].msgId, 'm2', '带 msgId');
    eq(w.runtime.peekUnread(KEY_OWNER).messages.length, 0, '交付后 unread 清空（不重复倒给模型）');
    eq(chatRuntime.status(KEY_OWNER).lastInboundAt, clock.t, '引擎锚点更新到新入站');
    eq(chatRuntime.status(KEY_OWNER).followUpsSinceInbound, 0, '补发计数清零');
    eq(w.wakes.length, 0, '等待中直接返回，不额外 wake');
    // 同一事件不会再次交付
    const p2 = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 2000 } });
    await flush();
    clock.t += 2000;
    chatRuntime.tick();
    const r2 = await p2;
    eq(r2.newMessages.length, 0, '已交付的消息不会重复');
  }
  // 让会话回到「模型回复后结束回合」的现实中：endTurn
  w.endTurn('sess-wx-1');

  // ── C. 补发提醒：等待中到期 1→2，第 3 次拒绝；新消息清零；不自动发送 ──────────────────
  {
    const p1 = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 300000, followUpAfterMs: 1000 } });
    await flush();
    clock.t += 1000;
    chatRuntime.tick();
    const r1 = await flush().then(() => p1);
    eq(r1.ok, true, '补发 1 返回');
    eq(r1.followUpDue, true, 'followUpDue 1');
    eq(r1.followUp.count, 1, '补发计数 1');
    ok(/补发提醒/.test(r1.hint) && /由你决定/.test(r1.hint), '提醒文案：由她决定');
    ok(/不会自动生成或发送/.test(r1.hint), '明确不自动发送');
    eq(chatRuntime.status(KEY_OWNER).followUpsSinceInbound, 1, '引擎计数 1');
    w.endTurn('sess-wx-1');
    const p2 = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 300000, followUpAfterMs: 1000 } });
    await flush(); clock.t += 1000; chatRuntime.tick();
    const r2 = await flush().then(() => p2);
    eq(r2.followUpDue, true, '补发 2 返回');
    eq(r2.followUp.count, 2, '补发计数 2');
    w.endTurn('sess-wx-1');
    const r3 = await svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 300000, followUpAfterMs: 1000 } });
    eq(r3.ok, false, '第 3 次补发被拒');
    eq(r3.code, 'FOLLOW_UP_LIMIT', 'FOLLOW_UP_LIMIT');
    eq(chatRuntime.status(KEY_OWNER).pendingFollowUpDueAt, null, '第 3 次不排');
    // 新消息清零
    const pReset = svc.callTool({ name: 'wx_wait_for_messages', token, args: { timeoutMs: 300000 } });
    await flush(); clock.t += 1000;
    w.push(OWNER, { msgId: 'm3', text: '又有新话题', senderName: '主人' });
    await runtime.tick();
    const reset = await flush().then(() => pReset);
    eq(reset.newMessages.length, 1, '新消息交付（清零）');
    eq(chatRuntime.status(KEY_OWNER).followUpsSinceInbound, 0, '新消息清零补发计数');
    w.endTurn('sess-wx-1');
    ok(chatRuntime.status(KEY_OWNER).pendingFollowUpDueAt === null, '新消息后能重新安排补发（无遗留）');
  }

  // ── D. 补发在回合结束后到期：唤回同一会话、同一 DSH sessionId、continuation 带【补发提醒】 ─────
  {
    const before = w.calls.prompt.length;
    const set = chatRuntime.setFollowUp(KEY_OWNER, 20000);
    ok(set.ok, '回合结束后可安排补发');
    clock.t += 20000;
    chatRuntime.tick();
    await flush();
    eq(w.wakes.length, 1, '补发到期经 runtime.wake 一次');
    eq(w.wakes[0].events[0].kind, 'follow_up_due', 'wake 事件 follow_up_due');
    eq(w.calls.prompt.length, before, 'notifyDirected 只排队唤醒（防抖）不立即投递');
    clock.t += 1001;
    await runtime.tick();
    eq(w.calls.prompt.length, before + 1, '防抖后投递同一会话一次');
    const fp = w.lastPromptText();
    ok(fp.includes('【补发提醒】'), '唤醒提示带【补发提醒】块');
    ok(fp.includes('不会自动生成或发送'), '提示不自动发送');
    eq(w.calls.prompt.at(-1)?.sessionId, 'sess-wx-1', '投给同一个 DSH 会话（不新建）');
    eq(w.calls.create.length, 1, '未新建会话');
    eq(chatRuntime.status(KEY_OWNER).followUpsSinceInbound, 1, '新一轮入站后的第 1 次补发计数 1');
    w.endTurn('sess-wx-1');
  }

  // ── E. 主循环/子系统定向事件：lease 内唤回同一会话；摘要进入提示；不新建会话 ──────────────
  {
    const before = w.calls.prompt.length;
    chatRuntime.directed(KEY_OWNER, { eventId: 'd1', source: 'work', kind: 'work-result', summary: '画画完成了：一张猫' });
    await flush();
    eq(w.wakes.length, 2, '定向事件经 wake 回调一次');
    clock.t += 1001;
    await runtime.tick();
    eq(w.calls.prompt.length, before + 1, '定向事件投递一次');
    const fp = w.lastPromptText();
    ok(fp.includes('【定向事件 · 来自 work】'), '提示带定向事件块');
    ok(fp.includes('画画完成了：一张猫'), '提示带事件摘要');
    eq(w.calls.prompt.at(-1)?.sessionId, 'sess-wx-1', '仍是同一个 DSH 会话');
    eq(w.calls.create.length, 1, '仍未新建会话');
    // 幂等：同 eventId 再来不重复唤
    chatRuntime.directed(KEY_OWNER, { eventId: 'd1', source: 'work', kind: 'work-result', summary: '重复' });
    await flush();
    eq(w.wakes.length, 2, '重复 eventId 不重复唤回');
    w.endTurn('sess-wx-1');
  }

  // ── F. 群：普通消息（非 @/无暗号/未引用）只重置静默锚点，不因 lease 额外唤醒 ───────────────
  {
    // 先在群里 @ 唤醒一次，建立会话与 lease
    w.push(GROUP, { msgId: 'g1', text: '@小助手 在吗', senderId: FRIEND, mentionedMe: true });
    await runtime.tick();
    clock.t += 1001; await runtime.tick();
    const gPrompt = w.calls.prompt.at(-1);
    ok(gPrompt && String(gPrompt.content?.[0]?.text || '').includes('群'), '群 @ 消息已唤醒');
    const gSession = gPrompt.sessionId;
    w.endTurn(gSession);
    const promptCount = w.calls.prompt.length;
    // 普通群消息（非 @）：不应触发新的模型回合
    clock.t += 5000;
    w.push(GROUP, { msgId: 'g2', text: '今天天气不错', senderId: FRIEND, mentionedMe: false });
    await runtime.tick();
    clock.t += 2000; await runtime.tick();
    await flush();
    eq(w.calls.prompt.length, promptCount, '群普通消息不因 active lease 额外唤醒');
    eq(chatRuntime.status(KEY_GROUP).lastInboundAt, clock.t - 2000, '群普通消息仍同步重置静默锚点');
    eq(chatRuntime.status(KEY_GROUP).followUpsSinceInbound, 0, '群普通消息也清零补发计数');
  }

  // ── G. 静默 5 分钟 → terminal；不补告别、不再唤醒 ───────────────────────────────────────
  {
    // 等群里 @ 唤醒的回合结束后的 lease 在 5 分钟到点：不产生新 prompt
    const promptCount = w.calls.prompt.length;
    clock.t += 5 * 60 * 1000 + 10;
    chatRuntime.tick();
    await flush();
    eq(chatRuntime.status(KEY_GROUP).status, 'closed', '5 分钟无新消息 → 引擎 closed');
    eq(w.calls.prompt.length, promptCount, '静默到期不调模型/不补告别');
    eq(chatRuntime.status(KEY_GROUP).closedReason, 'silence', 'closedReason=silence');
  }

  // ── H. 睡眠：只排队不投递；醒后交付给仍在等待的同一工具调用 ────────────────────────────────
  {
    // 给好友私聊发一条 @ 唤醒 → 拿到令牌与 session
    w.push(FRIEND, { msgId: 'f1', text: '你好', senderId: FRIEND });
    await runtime.tick(); clock.t += 1001; await runtime.tick();
    const fPrompt = w.lastPromptText();
    const fToken = w.tokenOf(fPrompt);
    const fSession = w.calls.prompt.at(-1)?.sessionId;
    ok(fToken.length > 8 && fSession, '好友唤醒有令牌与会话');
    w.fToken = fToken;
    w.endTurn(fSession);
    const p = svc.callTool({ name: 'wx_wait_for_messages', token: fToken, args: { timeoutMs: 300000 } });
    await flush();
    // 入睡
    flags.sleeping = true;
    chatRuntime.tick();
    clock.t += 2000;
    w.push(FRIEND, { msgId: 'f2', text: '睡了吗', senderId: FRIEND });
    await runtime.tick();
    let settled = false; p.then(() => { settled = true; });
    await flush();
    eq(settled, false, '睡眠中等待不返回新消息');
    eq(chatRuntime.status(KEY_FRIEND).status !== 'closed', true, '睡眠中不关本轮');
    eq(chatRuntime.status(KEY_FRIEND).queued >= 1, true, '睡眠中入站只排队');
    // 醒来 → 队列交给仍在等待的同一调用
    flags.sleeping = false;
    chatRuntime.tick();
    await flush();
    const r = await p;
    eq(r.ok, true, '醒来后等待返回');
    eq(r.terminal, false, '不是 terminal');
    eq(r.newMessages.length, 1, '交付睡眠期间排队的消息');
    eq(r.newMessages[0].text, '睡了吗', '消息正文');
    eq(w.runtime.peekUnread(KEY_FRIEND).messages.length, 0, '交付后 unread 清空');
  }

  // ── I. 静默到期/本轮已关闭后 wait → terminal 明确「不要发消息」，不重开 ─────────────────────
  {
    eq(chatRuntime.status(KEY_OWNER).status, 'closed', '主人会话已在 5 分钟静默后 closed');
    const st = chatRuntime.status(KEY_FRIEND);
    eq(st.status, 'active', '好友会话仍 active（刚等到新消息）');
    // 挂在等待里一直到 5 分钟静默到期：runtime 在到期时以 terminal 返回（不调模型、不补告别）
    const p = svc.callTool({ name: 'wx_wait_for_messages', token: w.fToken, args: {} });
    await flush();
    clock.t = st.silenceDeadlineAt + 1;
    chatRuntime.tick();
    const r = await flush().then(() => p);
    eq(r.ok, true, `静默到期 wait 正常返回 terminal: ${JSON.stringify(r).slice(0, 200)}`);
    eq(r.terminal, true, 'terminal=true');
    eq(r.newMessages.length, 0, '不伪造新消息');
    ok(/不要发消息/.test(r.hint), '明确不要发消息');
    ok(/静默结束/.test(r.hint), '说明静默结束');
    eq(chatRuntime.status(KEY_FRIEND).status, 'closed', '静默到期 → closed');
    // closed 后再 wait → terminal（CONVERSATION_CLOSED 语义），不重开
    const r2 = await svc.callTool({ name: 'wx_wait_for_messages', token: w.fToken, args: { timeoutMs: 300000 } });
    eq(r2.ok, true, 'closed 后 wait 正常返回 terminal');
    eq(r2.terminal, true, '仍 terminal');
    eq(chatRuntime.status(KEY_FRIEND).status, 'closed', 'closed 不被 wait 重开');
  }

  // ── J. R16 补丁：静默到期 → 取消当前 DSH 回合（session/cancel），无额外模型轮次/无外发；session 可再次接收新消息 ──
  {
    // 用好友会话：先新消息唤醒（会话此前 closed，应能重新打开同一 session），turn 保持进行中（模型正挂在等待工具里）。
    const before = w.calls.prompt.length;
    w.push(FRIEND, { msgId: 'f9', text: '还在吗', senderId: FRIEND });
    await runtime.tick();
    clock.t += 1001;
    await runtime.tick();
    eq(w.calls.prompt.length, before + 1, '新消息重新唤醒（closed 后仍可重新打开）');
    const active = w.runtime._debug().state.chats[KEY_FRIEND];
    ok(active && active.turn && active.turn.sessionId, '回合进行中（尚未 turn/end）');
    const sid = active.turn.sessionId;
    const deadline = chatRuntime.status(KEY_FRIEND).silenceDeadlineAt;
    const cancelBefore = w.calls.cancelTurn.length;
    const promptBeforeCancel = w.calls.prompt.length;
    const wakeBeforeCancel = w.wakes.length;
    // 时钟走到静默到期 → 引擎 closed → onSilenceExpired → cancelChatTurn → api.cancelTurn(sessionId)
    clock.t = deadline + 1;
    chatRuntime.tick();
    await flush();
    eq(chatRuntime.status(KEY_FRIEND).status, 'closed', '静默到期 → 引擎 closed');
    eq(w.calls.cancelTurn.length, cancelBefore + 1, '静默到期调用一次 DSH cancelTurn（session/cancel）');
    eq(w.calls.cancelTurn[cancelBefore].sessionId, sid, '取消的是当前等待/生成所在的同一个会话');
    eq(w.calls.prompt.length, promptBeforeCancel, '取消本身不投新 prompt（不产生额外模型轮次）');
    eq(w.wakes.length, wakeBeforeCancel, '静默到期不额外经引擎 wake');
    eq(w.runtime._debug().state.chats[KEY_FRIEND].wake, null, '清掉待发唤醒（不重排）');
    // DSH 因取消发出 turn/end（reason cancelled）→ 正常收尾：turn 清空；引擎已 closed，不 arm lease
    runtime.handleSessionEvent(sid, { type: 'turn/end', data: { turn: 't', reason: 'cancelled' } });
    await flush();
    eq(w.runtime._debug().state.chats[KEY_FRIEND].turn, null, '取消后的 turn/end 正常收尾');
    eq(chatRuntime.status(KEY_FRIEND).status, 'closed', 'turn/end 晚到也不会重开/重唤醒');
    eq(chatRuntime.status(KEY_FRIEND).activeLeaseUntil, null, 'closed 后不 arm lease');
    eq(w.calls.prompt.length, promptBeforeCancel, '取消后没有 goodbye/补话 prompt');
    // 之后新消息仍能重新打开同一个会话（同一 sessionId，不新建）
    clock.t += 5000;
    w.push(FRIEND, { msgId: 'f10', text: '回来啦', senderId: FRIEND });
    await runtime.tick();
    clock.t += 1001;
    await runtime.tick();
    eq(w.calls.prompt.length, promptBeforeCancel + 1, '静默结束后新消息再次唤醒');
    eq(w.calls.prompt.at(-1).sessionId, sid, '重新打开的是同一个 DSH 会话（未新建）');
    eq(chatRuntime.status(KEY_FRIEND).status, 'active', '引擎被新入站重新打开为 active');
    w.endTurn(sid);
  }

  // ── K. P74 R30 修复：S5 合法长回合（>旧 180s / >300s，新入站重置静默、连续等待与补发提醒≤2）不再被旧 watchdog 判超时/退休/重排 ──
  {
    const key = KEY_FRIEND;
    const beforePrompt = w.calls.prompt.length;
    const beforeCreate = w.calls.create.length;
    const beforeArchive = w.calls.archive.length;
    const beforeRetired = w.runtime._debug().sessions.retired.length;
    clock.t += 2000;
    w.push(FRIEND, { msgId: 'k-1', text: '我们慢慢聊', senderId: FRIEND });
    await runtime.tick(); clock.t += 1001; await runtime.tick();
    eq(w.calls.prompt.length, beforePrompt + 1, 'K: 新消息唤醒同一会话');
    const sid = w.calls.prompt.at(-1).sessionId;
    const turnsTimeoutBefore = w.runtime._debug().state.counters.turnsTimeout || 0;
    // 模型进入 wx_wait_for_messages 事件化长等待（与 toolWait 同一个 chatRuntime.beginWait）：等待零 token，turn 进行中
    const pWait = chatRuntime.beginWait(key, { timeoutMs: 300000, channel: 'wechat' });
    await flush();
    eq(chatRuntime.status(key).status, 'waiting', 'K: 引擎 waiting（模型挂在等待工具里）');
    // 181s 无任何 DSH 事件/入站（S5 合法等待，超过旧 180s 固定超时）：tick 不能超时/退休/重排/audit
    clock.t += 181000;
    await runtime.tick();
    let dbg = w.runtime._debug();
    ok(dbg.state.chats[key].turn && dbg.state.chats[key].turn.sessionId === sid, 'K: 181s 长等待中 turn 仍在（未被旧 180s 判超时）');
    eq(dbg.state.counters.turnsTimeout || 0, turnsTimeoutBefore, 'K: 不记 turnsTimeout');
    eq(dbg.sessions.retired.length, beforeRetired, 'K: 不新增 retired');
    eq(dbg.sessions.sessions[key]?.sessionId, sid, 'K: 会话映射仍指向同一 sessionId');
    eq(w.calls.archive.length, beforeArchive, 'K: 不归档');
    eq(w.calls.prompt.length, beforePrompt + 1, 'K: 不重新 wake/不投新 prompt');
    // 新入站重置静默：在 182s 到达（尚未到本段 5 分钟），等待正常返回并重置计时；
    // 之后继续推进到回合开始后 >330s（>旧 3 分钟超时、>5 分钟静默窗口）仍不退休。
    w.push(FRIEND, { msgId: 'k-2', text: '我还在，继续说', senderId: FRIEND });
    await runtime.tick();
    const wr = await flush().then(() => pWait);
    eq(wr.terminal, false, 'K: 新入站让等待正常返回（不是静默结束）');
    ok(wr.events.some((e) => e.kind === 'inbound'), 'K: 事件含 inbound');
    eq(chatRuntime.status(key).followUpsSinceInbound, 0, 'K: 新入站清零补发计数');
    clock.t += 149000; // 回合开始后累计 >330s、且 >旧 180s 闲置阈值
    await runtime.tick();
    dbg = w.runtime._debug();
    ok(dbg.state.chats[key].turn && dbg.state.chats[key].turn.sessionId === sid, 'K: 新入站重置后 >330s 仍在同一回合（引擎 active lease 保护）');
    eq(dbg.state.counters.turnsTimeout || 0, turnsTimeoutBefore, 'K: 仍不记 turnsTimeout');
    eq(dbg.sessions.retired.length, beforeRetired, 'K: 仍无新增 retired');
    eq(w.calls.prompt.length, beforePrompt + 1, 'K: 长等待期间不投新 prompt/不重复唤醒');
    // 同一回合里继续等待 + 连续补发提醒（1、2 次合法；第 3 次拒绝），旧 watchdog tick 不误触
    const pf1 = chatRuntime.beginWait(key, { timeoutMs: 300000, followUpAfterMs: 1000, channel: 'wechat' });
    await flush(); clock.t += 1000; chatRuntime.tick(); await runtime.tick(); await flush();
    const rfu1 = await pf1;
    eq(rfu1.followUpDue, true, 'K: 补发提醒 1 到期返回（只提醒，不自动发送）');
    eq(chatRuntime.status(key).followUpsSinceInbound, 1, 'K: 补发计数 1');
    const pf2 = chatRuntime.beginWait(key, { timeoutMs: 300000, followUpAfterMs: 1000, channel: 'wechat' });
    await flush(); clock.t += 1000; chatRuntime.tick(); await runtime.tick(); await flush();
    const rfu2 = await pf2;
    eq(rfu2.followUpDue, true, 'K: 补发提醒 2 到期返回');
    eq(chatRuntime.status(key).followUpsSinceInbound, 2, 'K: 补发计数 2');
    const rfu3 = await chatRuntime.beginWait(key, { timeoutMs: 300000, followUpAfterMs: 1000, channel: 'wechat' });
    eq(rfu3.ok, false, 'K: 第 3 次补发被拒（≤2 契约不变）');
    eq(rfu3.code, 'FOLLOW_UP_LIMIT', 'K: FOLLOW_UP_LIMIT');
    dbg = w.runtime._debug();
    ok(dbg.state.chats[key].turn && dbg.state.chats[key].turn.sessionId === sid, 'K: 多次等待/补发提醒不误触旧 watchdog');
    eq(dbg.state.counters.turnsTimeout || 0, turnsTimeoutBefore, 'K: 仍不记 turnsTimeout');
    eq(dbg.sessions.retired.length, beforeRetired, 'K: 仍无 retired');
    // 真正等到 5 分钟连续静默到期：统一引擎正常结束等待 → terminal + cancelTurn(同一 sessionId)，不 retire/不新建/不补告别
    const cancelBefore = w.calls.cancelTurn.length;
    const promptBeforeExpire = w.calls.prompt.length;
    const deadline = chatRuntime.status(key).silenceDeadlineAt;
    const pSilence = chatRuntime.beginWait(key, { timeoutMs: 300000, channel: 'wechat' });
    await flush();
    clock.t = deadline + 1;
    chatRuntime.tick();
    await flush();
    const rs = await pSilence;
    eq(rs.terminal, true, 'K: 5 分钟静默到期 terminal');
    eq(chatRuntime.status(key).status, 'closed', 'K: 引擎 closed');
    eq(w.calls.cancelTurn.length, cancelBefore + 1, 'K: 到期 cancelTurn 一次');
    eq(w.calls.cancelTurn[cancelBefore].sessionId, sid, 'K: 取消的是同一 sessionId');
    eq(w.runtime._debug().sessions.sessions[key]?.sessionId, sid, 'K: 静默结束不 retire（同一会话保留）');
    eq(w.runtime._debug().sessions.retired.length, beforeRetired, 'K: 无新增 retired（无 turn-timeout）');
    eq(w.calls.create.length, beforeCreate, 'K: 无新建 DSH 会话');
    eq(w.calls.prompt.length, promptBeforeExpire, 'K: 静默到期不调模型/不补告别');
    w.runtime.handleSessionEvent(sid, { type: 'turn/end', data: { turn: 't', reason: 'cancelled' } });
    await flush();
    eq(w.runtime._debug().state.chats[key].turn, null, 'K: 取消后 turn 收口');
    eq(chatRuntime.status(key).activeLeaseUntil, null, 'K: 不 arm lease');
    // 收口后再过很久 tick，也不会把健康会话误退休
    clock.t += 400000; await runtime.tick();
    eq(w.runtime._debug().sessions.retired.length, beforeRetired, 'K: 收口后长时间无消息不会再有 turn-timeout 退休');
    eq(w.runtime._debug().state.counters.turnsTimeout || 0, turnsTimeoutBefore, 'K: 全程 0 次 turnsTimeout');
    // 新入站复用同一会话
    w.push(FRIEND, { msgId: 'k-3', text: '又来找你啦', senderId: FRIEND });
    await runtime.tick(); clock.t += 1001; await runtime.tick();
    eq(w.calls.prompt.length, promptBeforeExpire + 1, 'K: 静默结束后新入站再次唤醒');
    eq(w.calls.prompt.at(-1).sessionId, sid, 'K: 复用同一 sessionId（不新建）');
    eq(w.calls.create.length, beforeCreate, 'K: 仍未新建会话');
    w.endTurn(sid);
  }

  // ── L. R23 单会话默认：超过旧 30/35 万 token 阈值也不会 auto-context 自动交接/退役（旧 auto-context 不再发生）──
  {
    const key = KEY_FRIEND;
    const sid = w.runtime._debug().sessions.sessions[key].sessionId;
    const retiredBefore = w.runtime._debug().sessions.retired.length;
    const createdBefore = w.calls.create.length;
    const promptsBefore = w.calls.prompt.length;
    w.runtime._debug().state.chats[key].turnUsage = 999999; // 远超旧 forceAtTokens=350000
    clock.t += 2000;
    w.push(FRIEND, { msgId: 'l-1', text: '继续同一会话', senderId: FRIEND });
    await runtime.tick(); clock.t += 1001; await runtime.tick();
    eq(w.calls.prompt.length, promptsBefore + 1, 'L: 新消息唤醒');
    eq(w.calls.prompt.at(-1).sessionId, sid, 'L: 超过旧 token 阈值仍复用同一会话（singleSession 默认生效）');
    eq(w.runtime._debug().sessions.retired.length, retiredBefore, 'L: 不再自动 retire（无 auto-context）');
    eq(w.calls.create.length, createdBefore, 'L: 未新建会话');
    ok(!w.runtime._debug().sessions.retired.slice(retiredBefore).some((x) => x.reason === 'auto-context'), 'L: 无 auto-context 退役记录');
    eq(w.runtime._debug().sessions.sessions[key]?.sessionId, sid, 'L: 会话映射仍是同一 sessionId');
    w.endTurn(sid);
  }

  console.log(`✓ test-chat-wechat-engine (${checks} checks)`);
} finally {
  cleanup();
}
