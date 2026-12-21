#!/usr/bin/env node
// P38-R4 / P43-R6：画画页 API（状态/设置/启动/上传/作品库/收藏/回收站/参考图/队列）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { json, readBody } from '../lib/http-guard.js';
import { createPaintHandler } from '../lib/routes/paint.js';
import { createPaintLibraryService } from '../lib/paint-library-service.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-route-'));
const inbox = path.join(tmp, 'inbox');
const output = path.join(tmp, 'out');
const stateDir = path.join(tmp, 'state');
const day = path.join(output, '2026-11-30');
fs.mkdirSync(day, { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
const outputFile = path.join(day, '小测_001.png');
fs.writeFileSync(outputFile, PNG);
fs.writeFileSync(`${outputFile}.json`, JSON.stringify({
  version: 2, mediaType: 'image', kind: 'image', model: 'image-qwen21', prompt: '猫', characterId: 'c1', characterName: '小测',
  width: 1, height: 1, at: new Date().toISOString(), mime: 'image/png',
}));

function makeRes() {
  return { status: 0, body: null, writeHead(code) { this.status = code; }, end(text) { try { this.body = JSON.parse(String(text)); } catch { this.body = String(text); } } };
}
function makeReq(body = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  return req;
}

const config = {
  subsystems: {
    paint: { enabled: true, gatewayUrl: 'http://127.0.0.1:8190', comfyUrl: 'http://127.0.0.1:8188', inboxDir: inbox, outputDir: output },
  },
};
const calls = { settings: [], start: 0, status: 0, cancel: [], abandon: [] };
const paint = {
  publicConfig: () => config.subsystems.paint,
  status: async () => { calls.status += 1; return { ok: true, service: { gateway: { ok: false } }, queue: { running: null, pending: 0 }, config: config.subsystems.paint, references: [], outputs: [] }; },
  listOutputs: () => [],
  startService: async () => { calls.start += 1; return { ok: true, started: true }; },
  queue: () => ({ running: null, pending: 1, pendingItems: [{ id: 'paint-a' }] }),
  cancel: (id) => {
    calls.cancel.push(id);
    if (id === 'paint-running') { const error = new Error('运行中'); error.code = 'PAINT_JOB_RUNNING'; throw error; }
    return { ok: true, id, status: 'cancelled' };
  },
  abandon: (id) => { calls.abandon.push(id); return { ok: true, id, status: 'running', abandoned: true }; },
};
const library = createPaintLibraryService({ stateDir, getConfig: () => config, pluginLog: () => {} });
const handler = createPaintHandler({
  json, readBody, paint, library,
  readQqConfig: () => ({ config }),
  saveQqConfig: (patch, options) => { calls.settings.push({ patch, options }); return { ok: true }; },
  fileStamp: () => 'stamp-1',
  isStale: (a, b) => Boolean(a && b && a !== b),
  QQ_CONFIG: 'config.json',
  readCurrentCharacter: () => ({ id: 'c1', name: '小测' }),
  pluginLog: () => {},
});

try {
  // GET 状态 + 作品库首页
  {
    const res = makeRes();
    await handler({ method: 'GET' }, res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.config.gatewayUrl, 'http://127.0.0.1:8190');
    assert.deepEqual(res.body.stamps, { qq: 'stamp-1' });
    assert.equal(calls.status, 1);
    assert.equal(res.body.library.total >= 1, true);
    assert.match(res.body.library.items[0].thumbUrl, /\/api\/paint\/media\?id=.*variant=thumb/);
    assert.equal(Array.isArray(res.body.trash), true);
    assert.equal(res.body.styles.length, 8);
    assert.equal(typeof res.body.storage.bytes, 'number');
    assert.equal(res.body.referencesPage.total, 0);
  }

  // 设置：非回环拒绝
  {
    const res = makeRes();
    await handler(makeReq({ action: 'settings', settings: { gatewayUrl: 'http://192.168.1.2:8190' } }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'PAINT_URL');
  }

  // 设置：保存并归一
  {
    const res = makeRes();
    await handler(makeReq({ action: 'settings', settings: { enabled: true, maxQueue: 2, defaultModels: { image: 'm2' } } }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.config.maxQueue, 2);
    assert.equal(res.body.config.defaultModels.image, 'm2');
    assert.equal(calls.settings.length, 1);
    assert.equal(calls.settings[0].patch.subsystems.paint.enabled, true);
  }

  // 设置：旧时间戳冲突
  {
    const res = makeRes();
    await handler(makeReq({ action: 'settings', baseStamp: { qq: 'old' }, settings: { maxQueue: 3 } }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'CONFIG_STALE');
  }

  // 启动服务
  {
    const res = makeRes();
    await handler(makeReq({ action: 'start-service' }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(calls.start, 1);
  }

  // 上传参考图
  let referenceId = '';
  {
    const res = makeRes();
    await handler(makeReq({ action: 'upload', filename: 'cat.png', data: PNG.toString('base64'), caption: '参考' }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(fs.existsSync(res.body.path), true);
    assert.equal(fs.readFileSync(res.body.path).length, PNG.length);
    const page = makeRes();
    await handler({ method: 'GET' }, page, new URL('http://127.0.0.1/api/paint'));
    assert.equal(page.body.referencesPage.total, 1);
    referenceId = page.body.referencesPage.items[0].id;
  }

  // 上传坏数据
  {
    const res = makeRes();
    await handler(makeReq({ action: 'upload', filename: 'x.png', data: 'not-base64' }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 400);
  }

  // 作品库：筛选/收藏/回收站/恢复/重建
  let outputId = '';
  {
    const list = makeRes();
    await handler(makeReq({ action: 'library', mediaType: 'image' }), list, new URL('http://127.0.0.1/api/paint'));
    assert.equal(list.body.ok, true);
    assert.equal(list.body.library.total >= 1, true);
    outputId = list.body.library.items[0].id;

    const fav = makeRes();
    await handler(makeReq({ action: 'favorite', id: outputId, favorite: true }), fav, new URL('http://127.0.0.1/api/paint'));
    assert.equal(fav.body.ok, true);
    const favOnly = makeRes();
    await handler(makeReq({ action: 'library', favoriteOnly: true }), favOnly, new URL('http://127.0.0.1/api/paint'));
    assert.equal(favOnly.body.library.total, 1);
    assert.equal(favOnly.body.library.items[0].favorite, true);

    const trash = makeRes();
    await handler(makeReq({ action: 'trash', id: outputId }), trash, new URL('http://127.0.0.1/api/paint'));
    assert.equal(trash.body.ok, true);
    assert.equal(fs.existsSync(outputFile), false);
    const trashId = trash.body.trash.id;
    assert.equal(fs.existsSync(trash.body.trash.trashPath), true);

    const afterTrash = makeRes();
    await handler(makeReq({ action: 'library' }), afterTrash, new URL('http://127.0.0.1/api/paint'));
    assert.equal(afterTrash.body.library.total, 0);
    const getTrash = makeRes();
    await handler({ method: 'GET' }, getTrash, new URL('http://127.0.0.1/api/paint'));
    assert.equal(getTrash.body.trash.length, 1);

    const restore = makeRes();
    await handler(makeReq({ action: 'restore', trashId }), restore, new URL('http://127.0.0.1/api/paint'));
    assert.equal(restore.body.ok, true);
    assert.equal(fs.existsSync(outputFile), true);

    const rebuilt = makeRes();
    await handler(makeReq({ action: 'rebuild-index' }), rebuilt, new URL('http://127.0.0.1/api/paint'));
    assert.equal(rebuilt.body.ok, true);
    assert.equal(rebuilt.body.total >= 1, true);
  }

  // 参考图回收站/恢复
  {
    const trash = makeRes();
    await handler(makeReq({ action: 'reference-trash', id: referenceId }), trash, new URL('http://127.0.0.1/api/paint'));
    assert.equal(trash.body.ok, true);
    const after = makeRes();
    await handler({ method: 'GET' }, after, new URL('http://127.0.0.1/api/paint'));
    assert.equal(after.body.referencesPage.total, 0);
    const restore = makeRes();
    await handler(makeReq({ action: 'reference-restore', trashId: trash.body.trash.id }), restore, new URL('http://127.0.0.1/api/paint'));
    assert.equal(restore.body.ok, true);
    const back = makeRes();
    await handler({ method: 'GET' }, back, new URL('http://127.0.0.1/api/paint'));
    assert.equal(back.body.referencesPage.total, 1);
  }

  // 取消排队 / 运行中改放弃
  {
    const empty = makeRes();
    await handler(makeReq({ action: 'cancel-queue' }), empty, new URL('http://127.0.0.1/api/paint'));
    assert.equal(empty.body.ok, true);
    assert.equal(empty.body.queue.pending, 1);

    const queued = makeRes();
    await handler(makeReq({ action: 'cancel-queue', id: 'paint-a' }), queued, new URL('http://127.0.0.1/api/paint'));
    assert.equal(queued.body.ok, true);
    assert.equal(queued.body.mode, 'cancel');
    assert.equal(calls.cancel.includes('paint-a'), true);

    const running = makeRes();
    await handler(makeReq({ action: 'cancel-queue', id: 'paint-running' }), running, new URL('http://127.0.0.1/api/paint'));
    assert.equal(running.body.ok, true);
    assert.equal(running.body.mode, 'abandon');
    assert.equal(calls.abandon.includes('paint-running'), true);
  }

  // 未知 action
  {
    const res = makeRes();
    await handler(makeReq({ action: 'nope' }), res, new URL('http://127.0.0.1/api/paint'));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'PAINT_ACTION');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('✅ test-paint-route：全部通过');
