#!/usr/bin/env node
/** 第四十五刀：route-assembly 的 method/path/pattern 装配。 */
import assert from 'node:assert/strict';
import { createBridgeRouteMap } from '../src/bridge/route-assembly.js';

const group = new Proxy({}, { get: () => () => {} });
const deps = Object.fromEntries([
  'biliRoutes', 'adminRoutes', 'roleRoutes', 'presetRoutes', 'planAlarmRoutes', 'dshModelRoutes',
  'socialV1Routes', 'slangRoutes', 'voiceRoutes', 'voiceSendRoutes', 'consoleHandlers',
  'socialV2InfoRoutes', 'socialV2AdminRoutes', 'socialV2SessionRoutes', 'socialV2ReadRoutes',
  'socialV2GroupRoutes',
  'socialV2SendRoutes', 'socialV2StickerTools', 'socialV2StickerSend', 'socialV2ObserveRoutes',
  'socialV2WaitRoutes', 'socialV2HomeToolRoutes', 'socialV2QqNoteRoutes', 'socialV2TokenRoutes', 'subsystemRoutes', 'socialV2MemoryRoutes', 'socialV2SlangToolRoutes',
  'ownerDeliveryRoutes',
  'lifecycleRoutes', 'notificationRoutes', 'imageRoutes', 'sendRoutes', 'memoryCardRoutes',
  'stickerAdminRoutes',
  'wechatToolRoutes',
  'wechatControlRoutes',
].map((k) => [k, group]));
deps.tokenHandler = () => {};

const routes = createBridgeRouteMap(deps);
assert.ok(routes.match('GET', '/api/bili/status'));
assert.ok(routes.match('GET', '/api/roles'));
assert.ok(routes.match('POST', '/api/socialV2/send-voice'));
assert.ok(routes.match('POST', '/api/socialV2/deliver'), 'P41 交付 AI 通道已装配');
assert.ok(routes.match('GET', '/api/socialV2/deliveries'), 'P41 交付控制台通道已装配');
assert.ok(routes.match('POST', '/api/socialV2/close'));
assert.ok(routes.match('POST', '/api/socialV2/group-list'));
assert.ok(routes.match('POST', '/api/socialV2/group-members'));
assert.ok(routes.match('POST', '/api/socialV2/group-history'));
assert.ok(routes.match('POST', '/api/notify/owner'));
assert.ok(routes.match('POST', '/api/send/group'));
assert.ok(routes.match('GET', '/api/socialV2/subsystem'));
assert.ok(routes.match('POST', '/api/socialV2/command'));
assert.ok(routes.match('GET', '/api/socialV2/token-usage'));
assert.ok(routes.match('GET', '/api/socialV2/qq-note'), 'P55-R5 会话技巧 GET 已装配');
assert.ok(routes.match('POST', '/api/socialV2/qq-note'), 'P55-R5 会话技巧 POST 已装配');
assert.ok(routes.match('ANY', '/api/voice/rules'), 'method:* 必须保留');
assert.ok(routes.match('GET', '/api/tokens/summary'));
assert.ok(routes.match('POST', '/api/tokens/daily'));
assert.ok(routes.match('POST', '/api/wechat/tool'), 'P73-S4 微信工具网关已装配');
// P73-S7：微信受控端点（小助手启停/重启 + 朋友圈预览/刷新/手动动作）。
for (const [method, pathname] of [
  ['POST', '/api/wechat/helper'], ['GET', '/api/wechat/moments'], ['POST', '/api/wechat/moments/refresh'],
  ['POST', '/api/wechat/moments/like'], ['POST', '/api/wechat/moments/comment'], ['POST', '/api/wechat/moments/publish'],
]) {
  assert.ok(routes.match(method, pathname), `P73-S7 微信受控端点已装配：${method} ${pathname}`);
}
assert.equal(routes.match('GET', '/api/wechat/helper'), null, '小助手控制只接受 POST');
assert.equal(routes.match('GET', '/api/no-such-route'), null);

console.log('✓ test-bridge-route-map');
