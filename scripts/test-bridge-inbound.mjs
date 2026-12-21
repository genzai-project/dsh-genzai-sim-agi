#!/usr/bin/env node
/** 第三十三刀：inbound 模块（入站早退 + pending 回答/审批/超时）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboundHandler } from '../src/bridge/inbound.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const bridge = fs.readFileSync('src/bridge.js', 'utf8');
const inbound = fs.readFileSync('src/bridge/inbound.js', 'utf8');
assert.ok(!bridge.includes('async function handleIncoming(kind'), 'bridge.js 仍定义 handleIncoming 原函数体');
assert.ok(!bridge.includes('async function handlePendingAnswer(p'), 'bridge.js 仍定义 handlePendingAnswer 原函数体');
assert.ok(bridge.includes('createInboundHandler'), 'bridge 未装配 createInboundHandler');
assert.ok(inbound.includes('export function createInboundHandler'), 'inbound.js 未导出 factory');

function make(overrides = {}) {
  const calls = [];
  const pending = new Map();
  const deps = {
    log: (...args) => calls.push(['log', ...args]),
    logThrottled: (...args) => { calls.push(['logThrottled', ...args]); return true; },
    appendActivity: (...args) => calls.push(['activity', ...args]),
    sendToQQ: async (...args) => calls.push(['sendToQQ', ...args]),
    api: { respond: async (payload) => { calls.push(['respond', payload]); return { ok: true }; } },
    withTimeout: async (p) => p,
    pending,
    buildQuestionAnswers: (answers, { sender }) => [{ text: `${sender}:${answers}` }],
    auditOwner: (...args) => calls.push(['audit', ...args]),
    auditActor: (id, owner) => ({ id, owner }),
    APPROVE_WORDS: new Set(['通过', 'ok']),
    REJECT_WORDS: new Set(['拒绝', 'no']),
    isOwnerOnlyFrame: () => false,
    getCfg: () => ({ questionTimeoutMs: 5 }),
    getCurrentMode: () => 'reserved2',
    getState: () => ({ sessions: {} }),
    getSocialV2: () => ({ conversations: new Map() }),
    getBot: () => ({}),
    convKey: (kind, id) => `${kind}:${id}`,
    ensureGroupMeta: async () => {},
    modeAllowed: () => true,
    senderBlocked: () => false,
    // NF-12 的 fail-fast 要求这些关键依赖存在；本文件只测早退/pending，给空桩即可。
    retireSession: () => {},
    forgetConversationCaches: () => {},
    drainPromptQueue: () => {},
    ...overrides,
  };
  const h = createInboundHandler(deps);
  return { h, calls, pending, deps };
}

// handleIncoming 早退：模式不允许
{
  const { h, calls } = make({ modeAllowed: () => false });
  await h.handleIncoming('group', '456', { user_id: 999, message: [] }, { ownerQQ: 1 });
  assert.equal(calls.some((c) => c[0] === 'logThrottled'), true);
  assert.equal(calls.some((c) => c[0] === 'activity'), false);
}

// handleIncoming 早退：黑名单在副作用之前
{
  const { h, calls } = make({ senderBlocked: () => true });
  await h.handleIncoming('group', '456', { user_id: 999, message: [] }, { ownerQQ: 1 });
  assert.equal(calls.filter((c) => c[0] === 'activity').length, 1);
  assert.equal(calls.some((c) => c[0] === 'log' && String(c[1]).includes('黑名单')), true);
}

// 提问回答成功：回执后删除 pending
{
  const { h, calls, pending } = make();
  const p = { kind: 'question', clientId: 'c', eventId: 'e' };
  pending.set('group:1', p);
  await h.handlePendingAnswer(p, '答案', 'group:1', true, '999', '小明');
  assert.equal(calls.some((c) => c[0] === 'respond'), true);
  assert.equal(pending.has('group:1'), false);
  assert.equal(calls.some((c) => c[0] === 'audit' && c[1] === 'question.answer'), true);
}

// owner-only 提问对非主人：不回答、不删 pending
{
  const { h, calls, pending } = make();
  const p = { kind: 'question', ownerOnly: true, clientId: 'c', eventId: 'e' };
  pending.set('group:1', p);
  await h.handlePendingAnswer(p, '答案', 'group:1', false, '777', '群友');
  assert.equal(calls.some((c) => c[0] === 'respond'), false);
  assert.equal(pending.has('group:1'), true);
}

// 审批：仅主人；无效词提示；通过/拒绝
{
  const { h, calls, pending } = make();
  const p = { kind: 'approval', clientId: 'c', eventId: 'e' };
  pending.set('group:1', p);
  await h.handlePendingAnswer(p, '通过', 'group:1', false, '777', '群友');
  assert.equal(calls.some((c) => c[0] === 'respond'), false);
  await h.handlePendingAnswer(p, '随便', 'group:1', true, '999', '主人');
  assert.equal(calls.some((c) => c[0] === 'sendToQQ' && String(c[2]).includes('通过')), true);
  assert.equal(pending.has('group:1'), true);
  await h.handlePendingAnswer(p, '通过', 'group:1', true, '999', '主人');
  assert.equal(pending.has('group:1'), false);
  assert.equal(calls.some((c) => c[0] === 'respond' && c[1].outcome.value === 'allowed-once'), true);
}

// cancelPendingEntry：不同 kind 都回执
{
  const { h, calls } = make();
  await h.cancelPendingEntry({ kind: 'question', clientId: 'c', eventId: 'e' });
  await h.cancelPendingEntry({ kind: 'approval', clientId: 'c', eventId: 'e' });
  assert.equal(calls.filter((c) => c[0] === 'respond').length, 2);
}

// registerPending：覆盖旧请求 + ownerOnly 标记
{
  const { h, calls, pending } = make({ isOwnerOnlyFrame: () => true });
  const old = { kind: 'question', timer: setTimeout(() => {}, 1000) };
  pending.set('group:1', old);
  await h.registerPending('group:1', { kind: 'question', clientId: 'c', eventId: 'e', questions: [] });
  assert.equal(pending.has('group:1'), true);
  assert.equal(pending.get('group:1').ownerOnly, true);
  assert.equal(calls.some((c) => c[0] === 'log' && String(c[1]).includes('覆盖')), true);
  clearTimeout(old.timer);
  clearTimeout(pending.get('group:1').timer);
}

// P75-R6 / D5-BE-L4：超时回执是后台发送；文案不变，reject/同步 throw 都被 catch 并记安全日志，不产生 unhandledRejection。
{
  const timeoutReceipt = '⏰ 等待回答超时，已取消该请求';
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // 正常发送：回执文案/挂起清理不变
  {
    const { h, calls, pending } = make({ getCfg: () => ({ questionTimeoutMs: 5 }) });
    await h.registerPending('group:7', { kind: 'question', clientId: 'c-timeout', eventId: 'e-timeout', questions: [] });
    assert.equal(pending.has('group:7'), true, '注册后挂起存在');
    await wait(30);
    assert.equal(pending.has('group:7'), false, '超时后移除挂起');
    assert.equal(calls.some((c) => c[0] === 'sendToQQ' && c[1] === 'group:7' && c[2] === timeoutReceipt), true,
      '超时回执文案与目标会话保持不变');
    assert.equal(calls.some((c) => c[0] === 'respond' && c[1]?.outcome?.kind === 'result'), true, '超时仍回执空答案取消挂起');
  }

  // 异步 reject / 同步 throw：都不逃逸，且有安全日志（日志经生产 log 会脱敏换行）
  for (const [label, sendToQQ] of [
    ['异步 reject', async () => { throw new Error('gateway down\nline2'); }],
    ['同步 throw', () => { throw new Error('sync gateway down'); }],
  ]) {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { h, calls, pending } = make({ getCfg: () => ({ questionTimeoutMs: 5 }), sendToQQ });
      await h.registerPending('group:8', { kind: 'question', clientId: 'c-fail', eventId: 'e-fail', questions: [] });
      assert.equal(pending.has('group:8'), true, `${label}：注册后挂起存在`);
      await wait(35);
      assert.equal(pending.has('group:8'), false, `${label}：超时后仍移除挂起`);
      assert.equal(calls.some((c) => c[0] === 'log' && String(c[1]).includes('发送超时回执失败') && String(c[1]).includes('gateway down')), true,
        `${label}：发送失败写入含错误摘要的安全日志`);
      assert.equal(unhandled.length, 0, `${label}：没有 unhandledRejection`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
}

// S2/NF-5：/reset 必须清掉按 key 记账的内存态、复用 retireSession（模型映射 + 退订 follow），
// 并把语音说话人上下文一起清掉。
{
  const h = await bridgeHarness();
  try {
    const key = 'private:123';
    const sid = 'reset-session-1';
    h.state.sessions[key] = sid;
    h.state.sessionPolicies[key] = 'policy';
    h.sessionModels.set(sid, 'fixture-model');
    h.voiceLastSpeaker.set(key, { userId: '123', isOwner: true, at: 1 });
    h.voiceOwnerAt.set(key, 1);
    h.seenForwardIds.set(key, new Set(['fwd-1']));
    h.socialV2.conversations.set(key, { agentToken: 'fixture-old-token' });

    const originalSend = h.bot.sendPrivateMessage;
    h.bot.sendPrivateMessage = async () => { throw new Error('gateway down'); };
    await h.sendToQQ(key, 'x');
    h.bot.sendPrivateMessage = originalSend;
    assert.equal(h.lastSendSucceeded(key), false, '失败发送应被记账');

    await h.handleIncoming('private', '123', {
      user_id: 123, self_id: 10001, message_id: 'm-reset',
      message: [{ type: 'text', data: { text: '/reset' } }],
    }, h.cfg);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.lastSendSucceeded(key), true, '/reset 后按 key 的失败标记必须清掉');
    assert.equal(key in h.state.sessions, false, '/reset 后会话映射必须删除');
    assert.equal(key in h.state.sessionPolicies, false, '/reset 后会话策略必须删除');
    assert.equal(h.sessionModels.has(sid), false, '/reset 必须清 sessionModels（内联复刻曾漏）');
    assert.equal(h.calls.forgot.includes(sid), true, '/reset 必须退订 follow 流（内联复刻曾漏）');
    assert.equal(h.calls.cancelled.includes(sid), true, '/reset 必须停掉 DSH 侧排队工作');
    assert.equal(h.calls.archived.includes(sid), true, '/reset 必须归档旧会话');
    assert.equal(h.voiceLastSpeaker.has(key), false, '/reset 必须清语音说话人上下文');
    assert.equal(h.voiceOwnerAt.has(key), false, '/reset 必须清语音主人时间戳');
    assert.equal(h.seenForwardIds.has(key), false, '/reset 必须清 forward 去重表');
    assert.equal(h.socialV2.conversations.has(key), false, '/reset 必须清二代会话状态');
    assert.equal(h.calls.sent.some((m) => String(m.text ?? '').includes('已重置会话')), true,
      '/reset 仍要给主人一句回执');
  } finally { await h.close(); }
}

// NF-5：没有任何会话映射的 key 也要清按 key 的缓存（旧实现整段跳过）。
{
  const h = await bridgeHarness();
  try {
    const key = 'group:456';
    h.voiceLastSpeaker.set(key, { userId: '999', isOwner: false, at: 1 });
    h.voiceOwnerAt.set(key, 1);
    await h.handleIncoming('group', '456', {
      user_id: 123, group_id: 456, self_id: 10001, message_id: 'm-reset-2',
      message: [{ type: 'text', data: { text: '/reset' } }],
    }, h.cfg);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.voiceLastSpeaker.has(key), false, '无会话映射时 /reset 也要清语音上下文');
    assert.equal(h.voiceOwnerAt.has(key), false, '无会话映射时 /reset 也要清语音时间戳');
    assert.equal(h.calls.sent.some((m) => String(m.text ?? '').includes('已重置会话')), false,
      '没有旧会话时不应声称「已重置会话」');
  } finally { await h.close(); }
}

// P75-R3 / D5-BE-M1：真实 bridge 装配（createInboundHandler 注入了 fetchOneBotImage）下，
// QQ 主人私聊带图 + 触发词会自动存进画画收件箱；其他情况不存，失败/慢取图不拖垮聊天。
{
  const inboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-inbound-'));
  const outDir = path.join(inboxDir, 'out');
  const h = await bridgeHarness({
    config: {
      allow: { private: ['123', '777'], groups: ['456'] },
      subsystems: { paint: { enabled: true, qqAutoSave: true, inboxDir, outputDir: outDir, maxPerMessage: 2 } },
    },
  });
  const waitFor = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  const index = () => {
    try { return JSON.parse(fs.readFileSync(path.join(inboxDir, 'index.json'), 'utf8')); } catch { return { items: [] }; }
  };
  const send = (event) => h.handleIncoming('private', String(event.user_id), { self_id: 10001, ...event }, h.cfg);
  const readLogs = () => ['bridge.log', 'qq-activity.log'].map((file) => {
    try { return fs.readFileSync(path.join(h.temp, 'state', file), 'utf8'); } catch { return ''; }
  }).join('\n');
  try {
    // 主人私聊带图 + 触发词 → 实际写入收件箱；正常入站/聊天上下文照常记录
    const marker = 'SECRET-CAPTION-R3';
    await send({
      user_id: 123, message_id: 'paint-owner-1',
      message: [
        { type: 'text', data: { text: `存一下 ${marker}` } },
        { type: 'image', data: { file: 'fixture-owner.png' } },
      ],
    });
    assert.equal(await waitFor(() => index().items.length === 1), true, '主人私聊带图 + 触发词应自动存参考图');
    assert.equal(h.calls.images.filter((file) => file === 'fixture-owner.png').length, 1, '每张图只向网关取一次');
    const saved = index().items[0];
    assert.equal(saved.source, 'QQ私聊');
    assert.equal(fs.existsSync(saved.path), true);
    const st = h.getSocialV2State('private:123');
    assert.ok((st?.unread || st?.recentMessages || []).some((m) => String(m.text).includes(marker)),
      '存图不得打断正常入站：聊天消息照常进入上下文');
    const paintLines = readLogs().split(/\r?\n/).filter((line) => line.includes('[画画]'));
    assert.ok(paintLines.length > 0, '存图成功应留下安全计数日志');
    for (const line of paintLines) {
      assert.ok(!line.includes(marker), '存图日志不写聊天正文');
      assert.ok(!line.includes('iVBORw0KGgo'), '存图日志不写图片 base64');
      assert.ok(!line.includes(inboxDir), '存图日志不写收件箱路径');
    }

    // 重复图（另一条消息同一张）→ 仍会取字节算 hash，但按 sha256 去重，不落第二份
    await send({
      user_id: 123, message_id: 'paint-owner-2',
      message: [
        { type: 'text', data: { text: '画这个' } },
        { type: 'image', data: { file: 'fixture-owner-dup.png' } },
      ],
    });
    assert.equal(await waitFor(() => h.calls.images.filter((file) => file === 'fixture-owner-dup.png').length === 1), true);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(index().items.length, 1, '重复图去重后索引仍为 1 条');
    assert.equal(fs.readdirSync(path.dirname(saved.path)).filter((file) => !file.endsWith('.meta.json')).length, 1,
      '重复图不落第二份文件');

    // 非主人 / 群聊 / 无触发词 / 无图 → 都不取图不保存
    const imagesBefore = h.calls.images.length;
    await send({
      user_id: 777, message_id: 'paint-other-1',
      message: [{ type: 'text', data: { text: '存一下' } }, { type: 'image', data: { file: 'other.png' } }],
    });
    await h.handleIncoming('group', '456', {
      user_id: 123, group_id: 456, self_id: 10001, message_id: 'paint-group-1',
      message: [{ type: 'text', data: { text: '存一下' } }, { type: 'image', data: { file: 'group.png' } }],
    }, h.cfg);
    await send({
      user_id: 123, message_id: 'paint-notrigger-1',
      message: [{ type: 'text', data: { text: '今天吃什么' } }, { type: 'image', data: { file: 'notrigger.png' } }],
    });
    await send({ user_id: 123, message_id: 'paint-noimage-1', message: [{ type: 'text', data: { text: '存一下' } }] });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.calls.images.length, imagesBefore, '非主人/群聊/无触发词/无图都不得触发取图');

    // 画画关闭
    h.cfg.subsystems.paint.enabled = false;
    await send({
      user_id: 123, message_id: 'paint-off-1',
      message: [{ type: 'text', data: { text: '存一下' } }, { type: 'image', data: { file: 'off.png' } }],
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(h.calls.images.length, imagesBefore, '画画关闭时不得取图');
    h.cfg.subsystems.paint.enabled = true;

    // qqAutoSave=false
    h.cfg.subsystems.paint.qqAutoSave = false;
    await send({
      user_id: 123, message_id: 'paint-auto-off-1',
      message: [{ type: 'text', data: { text: '存一下' } }, { type: 'image', data: { file: 'autooff.png' } }],
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(h.calls.images.length, imagesBefore, 'qqAutoSave=false 时不得取图');
    h.cfg.subsystems.paint.qqAutoSave = true;
    assert.equal(index().items.length, 1, '以上负例都不得新增参考图');

    // 不阻塞聊天/回执：取图慢时 handleIncoming 仍立即返回
    const originalGetImage = h.bot.getImage;
    h.bot.getImage = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return originalGetImage.apply(h.bot, args);
    };
    const started = Date.now();
    await send({
      user_id: 123, message_id: 'paint-slow-1',
      message: [{ type: 'text', data: { text: '参考这张' } }, { type: 'image', data: { file: 'slow.png' } }],
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 150, `存图取图不得阻塞入站主链（handleIncoming 用时 ${elapsed}ms）`);
    assert.equal(await waitFor(() => h.calls.images.includes('slow.png')), true, '后台取图最终仍执行');

    // 取图失败：不抛到入站主链，正常 QQ 入站照常入库；只记安全错误码
    h.bot.getImage = async () => { throw new Error(`gateway down ${marker}`); };
    await send({
      user_id: 123, message_id: 'paint-error-1',
      message: [{ type: 'text', data: { text: '画这张' } }, { type: 'image', data: { file: 'bad.png' } }],
    });
    await new Promise((resolve) => setTimeout(resolve, 160));
    const afterErr = h.getSocialV2State('private:123');
    assert.ok((afterErr?.unread || afterErr?.recentMessages || []).some((m) => m?.messageId === 'paint-error-1'),
      '存图失败后正常 QQ 入站仍照常入库');
    const errLines = readLogs().split(/\r?\n/).filter((line) => line.includes('[画画]') && line.includes('失败'));
    assert.ok(errLines.some((line) => line.includes('PAINT_MEDIA_FETCH_FAILED')), '存图失败日志只带安全错误码');
    for (const line of errLines) {
      assert.ok(!line.includes(marker), '存图失败日志不写聊天正文/异常消息');
      assert.ok(!line.includes('iVBORw0KGgo'), '存图失败日志不写图片 base64');
      assert.ok(!line.includes(inboxDir), '存图失败日志不写路径');
    }
    h.bot.getImage = originalGetImage;
  } finally {
    await h.close();
    fs.rmSync(inboxDir, { recursive: true, force: true });
  }
}

console.log('✓ test-bridge-inbound');
