#!/usr/bin/env node
/** 第三十二刀：images / authorize / notify / notice / memory-card 辅助端点。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImageRoutes } from '../src/bridge/routes/images.js';
import { createNotificationRoutes } from '../src/bridge/routes/notifications.js';
import { createMemoryCardRoutes } from '../src/bridge/routes/memory-card.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'route-assembly.js'), 'utf8');
for (const endpoint of ['/api/images/message', '/api/authorize/read', '/api/notify/owner', '/api/notice/timeout', '/api/memory-card/notify']) {
  assert.ok(bridge.includes(`path: '${endpoint}'`), `bridge.js 路由表缺少 ${endpoint}`);
}
for (const factory of ['createImageRoutes', 'createNotificationRoutes', 'createMemoryCardRoutes']) {
  assert.ok(bridge.includes(factory), `bridge.js 未装配 ${factory}`);
}

const sendJsonOf = (calls) => (body, status = 200) => calls.push({ body, status });
const last = (calls) => calls[calls.length - 1];
const url = (search = '') => ({ searchParams: new URLSearchParams(search), pathname: '/' });

// images
{
  const calls = [];
  const state = { mode: 'reserved2', tokenOk: true, allowed: true, toolOk: true, media: [], fetchError: null };
  const routes = createImageRoutes({
    getCfg: () => ({}), getCurrentMode: () => state.mode,
    agentTokenOk: () => state.tokenOk, modeAllowed: () => state.allowed, v2ToolEnabled: () => state.toolOk,
    findMessageMedia: () => state.media,
    fetchMediaData: async (media) => { if (state.fetchError) throw state.fetchError; return media.map((m) => ({ ...m, data: 'x' })); },
    log: () => {},
  });
  const sendJson = sendJsonOf(calls);
  await routes.message({ headers: {} }, {}, url('key=bad&messageId=1'), sendJson);
  assert.equal(last(calls).status, 400);
  await routes.message({ headers: {} }, {}, url('key=group:1'), sendJson);
  assert.equal(last(calls).status, 400);
  await routes.message({ headers: {} }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).status, 403, 'reserved2 无 token 必须 403');
  state.tokenOk = false;
  await routes.message({ headers: { 'x-agent-token': 'bad' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).status, 403);
  state.tokenOk = true;
  state.allowed = false;
  await routes.message({ headers: { 'x-agent-token': 't' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).status, 403);
  state.allowed = true;
  state.toolOk = false;
  await routes.message({ headers: { 'x-agent-token': 't' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).status, 403);
  state.toolOk = true;
  await routes.message({ headers: { 'x-agent-token': 't' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).body.media.length, 0);
  state.media = [{ file: 'f', kind: 'image' }];
  await routes.message({ headers: { 'x-agent-token': 't' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).body.images.length, 1);
  state.fetchError = new Error('gateway');
  await routes.message({ headers: { 'x-agent-token': 't' } }, {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last(calls).status, 500);
}

// notifications
{
  const calls = [];
  const state = {
    ownerQQ: '12345', tokenOk: true, allowed: true, mode: 'reserved2',
    sendError: null, mutes: {}, biliMutes: [], now: Date.now(),
  };
  const routes = createNotificationRoutes({
    getCfg: () => ({ ownerQQ: state.ownerQQ }), getCurrentMode: () => state.mode,
    readBody: async (req) => {
      if (typeof req.body !== 'string') return req.body ?? {};
      try { return JSON.parse(req.body || '{}'); } catch { return {}; }
    },
    agentTokenOk: () => state.tokenOk, modeAllowed: () => state.allowed,
    redactKnownTokensOnly: (s) => String(s),
    readLimitMutes: () => state.mutes, readBiliTimeoutMutes: () => state.biliMutes,
    LIMIT_MUTE_FILE: 'mutes.json', atomicWriteJson: () => {},
    gateEvents: { record: (e) => calls.push({ gate: e }) },
    getBot: () => ({ sendPrivateMessage: async () => { if (state.sendError) throw state.sendError; return { message_id: 1 }; } }),
    withTimeout: async (p) => p, text: (s) => s, escapeCqText: (s) => s,
    SEND_TIMEOUT_MS: 1000, log: () => {}, SENSITIVE_RE: /SECRET/,
  });
  const sendJson = sendJsonOf(calls);
  await routes.authorizeRead({}, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  await routes.authorizeRead({}, {}, url(), (b, s) => calls.push({ body: b, status: s }));
  // key 校验
  await routes.authorizeRead({}, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  // 用直接调用补 body
  state.tokenOk = false;
  await routes.authorizeRead({}, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  // 通过 readBody 的请求：统一用 req.body
  const authReq = (body) => ({ body, headers: {} });
  await routes.authorizeRead(authReq({ key: 'group:1' }), {}, url(), sendJson);
  assert.equal(last(calls).status, 403, '空 token 403');
  await routes.authorizeRead(authReq({ key: 'group:1', token: 'bad' }), {}, url(), sendJson);
  assert.equal(last(calls).status, 403);
  state.tokenOk = true;
  await routes.authorizeRead(authReq({ key: 'group:1', token: 't' }), {}, url(), sendJson);
  assert.equal(last(calls).status, 200);

  await routes.notifyOwner({ headers: { 'x-agent-token': 'x' }, body: '' }, {}, url(), sendJson);
  assert.equal(last(calls).status, 403);
  state.ownerQQ = '';
  await routes.notifyOwner({ headers: {}, body: '' }, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  state.ownerQQ = '12345';
  await routes.notifyOwner({ headers: {}, body: JSON.stringify({ message: '' }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  await routes.notifyOwner({ headers: {}, body: JSON.stringify({ message: 'x'.repeat(4001) }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  await routes.notifyOwner({ headers: {}, body: JSON.stringify({ message: 'SECRET' }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 403);
  await routes.notifyOwner({ headers: {}, body: JSON.stringify({ message: 'hello' }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 200);
  state.sendError = new Error('offline');
  await routes.notifyOwner({ headers: {}, body: JSON.stringify({ message: 'hello' }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 502);
  state.sendError = null;

  await routes.noticeTimeout({ headers: { 'x-agent-token': 'x' }, body: '' }, {}, url(), sendJson);
  assert.equal(last(calls).status, 403);
  await routes.noticeTimeout({ headers: {}, body: JSON.stringify({}) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  state.mutes = { muted: { X: true } };
  await routes.noticeTimeout({ headers: {}, body: JSON.stringify({ code: 'X' }) }, {}, url(), sendJson);
  assert.equal(last(calls).body.muted, true);
  state.mutes = {};
  state.biliMutes = ['X'];
  await routes.noticeTimeout({ headers: {}, body: JSON.stringify({ code: 'X' }) }, {}, url(), sendJson);
  assert.equal(last(calls).body.muted, true);
  state.biliMutes = [];
  await routes.noticeTimeout({ headers: {}, body: JSON.stringify({ code: 'Y', source: 's' }) }, {}, url(), sendJson);
  assert.equal(last(calls).body.reported, true);
  assert.equal(calls.some((c) => c.gate?.dedupeKey === 'timeout:Y:s'), true);
}

// memory-card
{
  const calls = [];
  const state = { ownerQQ: '12345', cooldown: new Map(), sendError: null };
  const routes = createMemoryCardRoutes({
    getCfg: () => ({ ownerQQ: state.ownerQQ }), readBody: async (req) => req.body ?? '',
    memoryCardNotifyAt: state.cooldown,
    getBot: () => ({ sendPrivateMessage: async () => { if (state.sendError) throw state.sendError; return { message_id: 1 }; } }),
    withTimeout: async (p) => p, text: (s) => s, escapeCqText: (s) => s,
    SEND_TIMEOUT_MS: 1000, log: () => {}, auditOwner: () => calls.push({ audit: true }),
  });
  const sendJson = sendJsonOf(calls);
  state.ownerQQ = '';
  await routes.notify({ body: '{}' }, {}, url(), sendJson);
  assert.equal(last(calls).status, 400);
  state.ownerQQ = '12345';
  await routes.notify({ body: JSON.stringify({ level: 1 }) }, {}, url(), sendJson);
  assert.equal(last(calls).body.ok, true);
  assert.equal(last(calls).body.skipped, undefined);
  await routes.notify({ body: JSON.stringify({ level: 1 }) }, {}, url(), sendJson);
  assert.equal(last(calls).body.skipped, 'cooldown');
  state.cooldown.clear();
  state.sendError = new Error('offline');
  await routes.notify({ body: JSON.stringify({ level: 2 }) }, {}, url(), sendJson);
  assert.equal(last(calls).status, 502);
}

console.log('✓ test-bridge-aux-routes');
