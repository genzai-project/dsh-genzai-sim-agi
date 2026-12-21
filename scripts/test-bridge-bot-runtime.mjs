#!/usr/bin/env node
/** 第四十六刀：bot 事件注册与健康/登录边沿。 */
import assert from 'node:assert/strict';
import { attachBotRuntime } from '../src/bridge/bot-runtime.js';

const handlers = {};
const bot = {
  url: 'ws://snowluma',
  onPrivateMessage: (fn) => { handlers.private = fn; },
  onGroupMessage: (fn) => { handlers.group = fn; },
  onNotice: (type, fn) => { handlers.notice = fn; },
  onEvent: (fn) => { handlers.event = fn; },
  onBotStatus: (fn) => { handlers.botStatus = fn; },
  on: (type, fn) => { handlers[type] = fn; },
  getLoginInfo: async () => ({ nickname: 'DeepSeek', user_id: 42 }),
};
const state = { incoming: [], pokes: 0, upstream: [], health: [], online: [], logs: [], restored: [], healed: [] };
const health = { connected: false, everConnected: false, downReason: '', downTimer: null };
attachBotRuntime(bot, {
  getCfg: () => ({ snowluma: { wsUrl: 'ws://snowluma' } }),
  snowlumaHealth: health,
  handleIncoming: async (kind, id, event) => state.incoming.push([kind, id, event]),
  handlePokeNotice: async () => { state.pokes += 1; },
  noteUpstreamPacket: (post) => state.upstream.push(post),
  noteReceiveHealth: (good, source) => state.health.push([good, source]),
  setAccountOnline: (online, source) => state.online.push([online, source]),
  reportSnowlumaHealth: () => {},
  log: (...a) => state.logs.push(a.join(' ')),
  notifySendChannelUp: () => {},
  notifySendChannelDown: () => {},
  pollSnowlumaStatus: async () => {},
  reconcileAllowlist: () => {},
  saveQqSelfIdentity: () => {},
  runHistoryCatchUp: async () => {},
  syncTokenToFile: async () => {},
  healTokenIfStale: async (reason) => state.healed.push(reason),
  setSelfNickname: (v) => state.restored.push(['nickname', v]),
  setSelfDisplayName: (v) => state.restored.push(['display', v]),
  setSelfUserId: (v) => state.restored.push(['userId', v]),
});

// 自己消息过滤
await handlers.private({ user_id: 42, self_id: 42 });
assert.equal(state.incoming.length, 0);
await handlers.private({ user_id: 7, self_id: 42 });
assert.deepEqual(state.incoming[0].slice(0, 2), ['private', 7]);
await handlers.group({ sender: { user_id: 42 }, self_id: 42 });
assert.equal(state.incoming.length, 1);
await handlers.group({ sender: { user_id: 7 }, self_id: 42, group_id: 1 });
assert.deepEqual(state.incoming[1].slice(0, 2), ['group', 1]);

// 拍一拍
await handlers.notice({ post_type: 'notice' });
assert.equal(state.pokes, 1);

// 心跳：上游包 + receive health + online
handlers.event({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { good: true, online: true } });
assert.deepEqual(state.upstream.at(-1), 'meta_event/heartbeat');
assert.deepEqual(state.health.at(-1), [true, 'heartbeat']);
assert.deepEqual(state.online.at(-1), [true, 'heartbeat']);

// bot_status
handlers.botStatus({ sub_type: 'offline' });
assert.deepEqual(state.online.at(-1), [false, 'bot_status']);
handlers.botStatus({ sub_type: 'online' });
assert.deepEqual(state.online.at(-1), [true, 'bot_status']);

// open：健康 + 登录信息 + 身份落盘 + 补历史
await handlers.open();
assert.equal(health.connected, true);
assert.equal(health.everConnected, true);
assert.deepEqual(state.restored, [['nickname', 'deepseek'], ['display', 'DeepSeek'], ['userId', '42']]);

console.log('✓ test-bridge-bot-runtime');
