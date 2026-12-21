#!/usr/bin/env node
/** 第三十三刀：inbound 的拍一拍分支（黑名单/睡眠/唤醒；旧「非 reserved2 只记录」分支已随 R3 删除）。 */
import assert from 'node:assert/strict';
import { createInboundHandler } from '../src/bridge/inbound.js';

function make(overrides = {}) {
  const calls = [];
  const state = { mode: 'reserved2', paused: false, bootstrapSent: false, pokeTrigger: true, blocked: false };
  const st = { bootstrapSent: false, wakeConfig: { triggers: { poke: true } } };
  const deps = {
    convKey: (kind, id) => `${kind}:${id}`,
    modeAllowed: () => true,
    senderBlocked: () => state.blocked,
    appendActivity: (...args) => calls.push(['activity', ...args]),
    log: (...args) => calls.push(['log', ...args]),
    resolveGroupMemberName: async () => '名片',
    appendSocialV2Poke: (key, info) => { calls.push(['poke', key, info]); return { text: '拍了拍' }; },
    getSocialV2State: () => st,
    saveSocialV2State: () => calls.push(['save']),
    scheduleWakeV2: (key, reason) => calls.push(['wake', key, reason]),
    getCfg: () => ({ ownerQQ: '999', deny: { users: [] } }),
    getCurrentMode: () => state.mode,
    getSocialV2: () => ({ paused: state.paused }),
    // NF-12 fail-fast 需要的关键依赖（本文件不触发 /reset 等分支）。
    getState: () => ({ sessions: {} }),
    sendToQQ: async () => {},
    api: { respond: async () => ({ ok: true }) },
    withTimeout: async (p) => p,
    retireSession: () => {},
    forgetConversationCaches: () => {},
    drainPromptQueue: () => {},
    ...overrides,
  };
  const h = createInboundHandler(deps);
  return { h, calls, state, st };
}
const ev = (over = {}) => ({ sub_type: 'poke', self_id: 1, group_id: 456, sender_id: 777, target_id: 1, ...over });

// 非 poke 直接忽略
{
  const { h, calls } = make();
  await h.handlePokeNotice({ sub_type: 'notify' });
  assert.equal(calls.length, 0);
}
// 自己拍自己忽略
{
  const { h, calls } = make();
  await h.handlePokeNotice(ev({ sender_id: 1 }));
  assert.equal(calls.length, 0);
}
// 黑名单不响应
{
  const { h, calls, state } = make({ senderBlocked: () => true });
  await h.handlePokeNotice(ev());
  assert.equal(calls.some((c) => c[0] === 'activity' && String(c[1]).includes('黑名单')), true);
  assert.equal(calls.some((c) => c[0] === 'poke'), false);
}
// reserved2 首次拍一拍：bootstrap
{
  const { h, calls, st } = make();
  await h.handlePokeNotice(ev());
  assert.equal(calls.some((c) => c[0] === 'poke'), true);
  assert.equal(st.bootstrapSent, true);
  assert.equal(calls.some((c) => c[0] === 'wake' && c[2] === 'bootstrap'), true);
}
// 已 bootstrap 且 triggers.poke：普通 poke 唤醒
{
  const { h, calls, st } = make();
  st.bootstrapSent = true;
  await h.handlePokeNotice(ev());
  assert.equal(calls.some((c) => c[0] === 'wake' && c[2] === 'poke'), true);
}
// 暂停不唤醒
{
  const { h, calls, state, st } = make();
  state.paused = true;
  st.bootstrapSent = true;
  await h.handlePokeNotice(ev());
  assert.equal(calls.some((c) => c[0] === 'wake'), false);
}

console.log('✓ test-bridge-poke');
