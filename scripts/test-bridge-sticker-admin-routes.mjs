#!/usr/bin/env node
/** 第十七刀：表情库管理端已迁出 bridge；列表/同步/笔记/备注语义不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStickerAdminRoutes } from '../src/bridge/routes/stickers.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const suffix of ['sync', 'note', 'remark']) {
  assert.ok(!bridge.includes(`req.method === 'POST' && url.pathname === '/api/stickers/${suffix}'`), `bridge.js 仍内联 /api/stickers/${suffix}`);
}
assert.ok(bridge.includes('createStickerAdminRoutes'), 'bridge.js 未装配 createStickerAdminRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: { socialV2: { sticker: { maxListCount: 5 } } },
    synced: { entries: [{ id: 'sync-entry' }], syncedAt: 111, fromCache: true },
    entries: [{ id: 'fallback-entry' }],
    syncedAt: 222,
    writable: false,
    noteResult: { id: 'ok' },
    remarkError: null,
  };
  const routes = createStickerAdminRoutes({
    getCfg: () => state.cfg,
    readBody: async (req) => req.body ?? {},
    syncStickerLibrary: async (force) => { state.calls.push(['sync', force]); return state.synced; },
    getStickerEntries: () => state.entries,
    getStickerSyncedAt: () => state.syncedAt,
    getStickerStoreWritable: () => state.writable,
    formatStickerList: (entries, query, count) => { state.calls.push(['format', entries, query, count]); return { matched: 1, total: 1, stickers: [{ id: 's1' }] }; },
    applyStickerNoteV2: (id, patch) => { state.calls.push(['note', id, patch]); return state.noteResult; },
    setStickerRemarkV2: async (id, remark) => {
      state.calls.push(['remark', id, remark]);
      if (state.remarkError) throw new Error(state.remarkError);
      return { id, desc: remark };
    },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });

// list：query/count 裁剪 + sync 缓存字段 + writable
{
  const { state, routes, sendJson, last } = make();
  await routes.list({}, {}, url('query=%20x%20&count=999'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.matched, 1);
  assert.equal(last().body.syncedAt, 111);
  assert.equal(last().body.fromCache, true);
  assert.equal(last().body.writable, false);
  const formatCall = state.calls.find((c) => c[0] === 'format');
  assert.deepEqual(formatCall[1], state.synced.entries);
  assert.equal(formatCall[2], 'x');
  assert.equal(formatCall[3], 5, 'count 必须被 maxListCount 截断');
  assert.deepEqual(state.calls.find((c) => c[0] === 'sync'), ['sync', false]);
}

// list：sync 返回 null 时回退本地 entries/syncedAt
{
  const { state, routes, sendJson, last } = make();
  state.synced = null;
  state.writable = true;
  await routes.list({}, {}, url(), sendJson);
  const formatCall = state.calls.find((c) => c[0] === 'format');
  assert.deepEqual(formatCall[1], state.entries);
  assert.equal(last().body.syncedAt, 222);
  assert.equal(last().body.fromCache, false);
  assert.equal(last().body.writable, true);
}

// sync：force=true + total/syncedAt
{
  const { state, routes, sendJson, last } = make();
  await routes.sync({}, {}, url(), sendJson);
  assert.deepEqual(state.calls.find((c) => c[0] === 'sync'), ['sync', true]);
  assert.equal(last().body.total, 1);
  assert.equal(last().body.syncedAt, 111);
}

// note：必填、字段裁剪、404
{
  const { state, routes, sendJson, last } = make();
  await routes.note({ body: {} }, {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.note({
    body: {
      stickerId: ' s1 ', note: ' n ', tags: ['a', ' ', 'b'], usage: 'u', emotion: '开心',
      emotionAlt: 'x， y', content: 'c', keywords: ['1', '2'],
    },
  }, {}, url(), sendJson);
  const call = state.calls.find((c) => c[0] === 'note');
  assert.equal(call[1], 's1');
  assert.deepEqual(call[2].tags, ['a', 'b']);
  assert.deepEqual(call[2].emotionAlt, ['x', 'y']);
  assert.deepEqual(call[2].keywords, ['1', '2']);
  assert.equal(call[2].note, 'n');
  state.noteResult = null;
  await routes.note({ body: { stickerId: 'nope' } }, {}, url(), sendJson);
  assert.equal(last().status, 404);
}

// remark：必填、成功、失败 500
{
  const { state, routes, sendJson, last } = make();
  await routes.remark({ body: {} }, {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.remark({ body: { stickerId: 's1', remark: '备注' } }, {}, url(), sendJson);
  assert.equal(last().body.sticker.desc, '备注');
  state.remarkError = 'boom';
  await routes.remark({ body: { stickerId: 's1' } }, {}, url(), sendJson);
  assert.equal(last().status, 500);
  assert.match(last().body.error, /boom/);
}

assert.throws(() => createStickerAdminRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-sticker-admin-routes');
