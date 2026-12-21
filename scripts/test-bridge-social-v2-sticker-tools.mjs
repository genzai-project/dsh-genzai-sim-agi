#!/usr/bin/env node
/** 第二十五刀：socialV2 表情库工具（image/self-image/note/remark/list）已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2StickerTools } from '../src/bridge/routes/social-v2-sticker-tools.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image'", "req.method === 'GET' && url.pathname === '/api/socialV2/self-image'", "req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note'", "req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark'", "req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2StickerTools'), 'bridge.js 未装配 createSocialV2StickerTools');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-sticker-tools-'));
fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: { socialV2: { sticker: { maxListCount: 5 } } },
    stickerEnabled: true,
    imageInputSupport: true,
    tokenOk: true,
    sessionAllowed: true,
    toolFlags: { getStickerImage: true, getSelfImage: true, stickerNote: true, setStickerRemark: true, listStickers: true },
    entry: { id: 's1', desc: 'd', localNote: 'n', tags: ['t'], url: 'https://cdn/x.png', md5: 'm' },
    fetchError: null,
    dims: { width: 10, height: 10 },
    noteResult: { id: 's1' },
    remarkError: null,
    synced: { entries: [{ id: 'sync' }], syncedAt: 111, fromCache: true },
    entries: [{ id: 'fallback' }],
    syncedAt: 222,
    lastForced: 0,
    formatArgs: null,
  };
  const routes = createSocialV2StickerTools({
    getCfg: () => state.cfg,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    ROOT: tmp,
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: (flag) => state.toolFlags[flag] !== false,
    stickerEnabled: () => state.stickerEnabled,
    getStickerImageData: async () => state.entry,
    getImageInputSupport: () => state.imageInputSupport,
    mediaFallbackText: (media, noun) => `fallback:${noun}:${media.emojiId || media.id}`,
    safeFetchBuffer: async () => {
      if (state.fetchError) throw new Error(state.fetchError);
      return { buffer: Buffer.from('png') };
    },
    getMaxMediaBytes: () => 1000,
    getMaxMediaPixels: () => 1000,
    getImageDimensions: () => state.dims,
    mimeFromBuffer: () => 'image/png',
    mimeFromUrl: () => 'image/jpeg',
    applyStickerNoteV2: (id, patch) => { state.calls.push(['note', id, patch]); return state.noteResult; },
    setStickerRemarkV2: async (id, remark) => {
      state.calls.push(['remark', id, remark]);
      if (state.remarkError) throw new Error(state.remarkError);
      return { id, desc: remark };
    },
    syncStickerLibrary: async (force) => { state.calls.push(['sync', force]); return state.synced; },
    getStickerEntries: () => state.entries,
    getStickerSyncedAt: () => state.syncedAt,
    formatStickerList: (entries, query, count) => { state.formatArgs = { entries, query, count }; return { total: 1, stickers: [] }; },
    getLastForcedAgentStickerSync: () => state.lastForced,
    setLastForcedAgentStickerSync: (value) => { state.lastForced = value; },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });

// image：门禁 / fallback / 成功 / 像素 / 异常
{
  const { state, routes, sendJson, last } = make();
  state.stickerEnabled = false;
  await routes.image(req('GET'), {}, url('key=group:1&stickerId=s1'), sendJson);
  assert.equal(last().status, 403);
  state.stickerEnabled = true;
  await routes.image(req('GET'), {}, url(''), sendJson);
  assert.equal(last().status, 400);
  state.imageInputSupport = false;
  await routes.image(req('GET'), {}, url('key=group:1&stickerId=s1'), sendJson);
  assert.equal(last().body.text, 'fallback:表情:s1');
  state.imageInputSupport = true;
  await routes.image(req('GET'), {}, url('key=group:1&stickerId=s1'), sendJson);
  assert.equal(last().body.image.mimeType, 'image/png');
  assert.equal(Buffer.from(last().body.image.data, 'base64').toString(), 'png');

  state.dims = { width: 100, height: 100 };
  await routes.image(req('GET'), {}, url('key=group:1&stickerId=s1'), sendJson);
  assert.equal(last().status, 400);
  state.dims = { width: 10, height: 10 };
  state.fetchError = 'boom';
  await routes.image(req('GET'), {}, url('key=group:1&stickerId=s1'), sendJson);
  assert.equal(last().status, 500);
}

// self-image：fallback / 缺失 / 成功（临时 assets）
{
  const { state, routes, sendJson, last } = make();
  await routes.selfImage(req('GET'), {}, url(''), sendJson);
  assert.equal(last().status, 400);
  state.imageInputSupport = false;
  await routes.selfImage(req('GET'), {}, url('key=group:1'), sendJson);
  assert.match(last().body.text, /不支持图片输入/);
  state.imageInputSupport = true;
  await routes.selfImage(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 404);
  fs.writeFileSync(path.join(tmp, 'assets', 'deepseek娘.png'), Buffer.from('self'));
  await routes.selfImage(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().body.image.mimeType, 'image/png');
  assert.equal(Buffer.from(last().body.image.data, 'base64').toString(), 'self');
}

// note：关闭 / 必填 / 裁剪 / 404 / 成功
{
  const { state, routes, sendJson, last } = make();
  state.stickerEnabled = false;
  await routes.note(req('POST', { key: 'group:1', stickerId: 's1' }), {}, url(), sendJson);
  assert.equal(last().status, 403);
  state.stickerEnabled = true;
  await routes.note(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.note(req('POST', {
    key: 'group:1', stickerId: 's1', note: ' n ', tags: ['a', ' ', 'b'], emotionAlt: 'x， y', keywords: ['1', '2'],
  }), {}, url(), sendJson);
  const patch = state.calls.find((c) => c[0] === 'note')[2];
  assert.deepEqual(patch.tags, ['a', 'b']);
  assert.deepEqual(patch.emotionAlt, ['x', 'y']);
  assert.deepEqual(patch.keywords, ['1', '2']);
  assert.equal(patch.note, 'n');
  state.noteResult = null;
  await routes.note(req('POST', { key: 'group:1', stickerId: 'nope' }), {}, url(), sendJson);
  assert.equal(last().status, 404);
}

// remark：关闭 / 必填 / 异常 / 成功
{
  const { state, routes, sendJson, last } = make();
  await routes.remark(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  state.remarkError = 'boom';
  await routes.remark(req('POST', { key: 'group:1', stickerId: 's1' }), {}, url(), sendJson);
  assert.equal(last().status, 500);
  state.remarkError = null;
  await routes.remark(req('POST', { key: 'group:1', stickerId: 's1', remark: 'r' }), {}, url(), sendJson);
  assert.equal(last().body.sticker.desc, 'r');
}

// list：GET 不强刷 / POST force / 10 秒节流 / count 裁剪 / null sync 回退
{
  const { state, routes, sendJson, last } = make();
  await routes.list(req('GET'), {}, url('key=group:1&count=999'), sendJson);
  assert.deepEqual(state.calls.find((c) => c[0] === 'sync'), ['sync', false]);
  assert.equal(state.formatArgs.count, 5);
  assert.equal(last().body.syncedAt, 111);

  await routes.list(req('POST', { key: 'group:1', refresh: true }, { 'x-agent-token': 't' }), {}, url(), sendJson);
  assert.deepEqual(state.calls.filter((c) => c[0] === 'sync').pop(), ['sync', true]);
  assert.ok(state.lastForced > 0);

  const prev = state.lastForced;
  await routes.list(req('POST', { key: 'group:1', refresh: true }, { 'x-agent-token': 't' }), {}, url(), sendJson);
  assert.deepEqual(state.calls.filter((c) => c[0] === 'sync').pop(), ['sync', false], '10 秒内第二次必须降级');
  assert.equal(state.lastForced, prev);

  state.synced = null;
  await routes.list(req('GET'), {}, url('key=group:1'), sendJson);
  assert.deepEqual(state.formatArgs.entries, state.entries);
  assert.equal(last().body.syncedAt, 222);
}

assert.throws(() => createSocialV2StickerTools({}), /缺少依赖/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-bridge-social-v2-sticker-tools');
