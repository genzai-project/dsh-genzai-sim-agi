// P54-R5：`/video/library` + `/video` POST 片库动作的 HTTP e2e（生产 handler）。
// 临时数据根 + 本机 http server + 真 createVideoService（片库注入假 probe），不碰真实 data/。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-library-route-'));
const TMP_GUARD = path.join(os.tmpdir(), 'genzai-video-library-route-');
if (!DATA.startsWith(TMP_GUARD)) throw new Error(`临时目录越界：${DATA}`);
process.env.GENZAI_DATA_HOME = DATA;
const VIDEO = path.join(DATA, 'video');
const VIDEOS = path.join(VIDEO, 'videos');
const LIB = path.join(VIDEO, 'library.json');
fs.mkdirSync(VIDEOS, { recursive: true });
fs.mkdirSync(path.join(VIDEO, 'shots', 'covers'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
  else passed += 1;
}
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
const FIXED = Date.UTC(2026, 11, 6, 3, 0, 0);
const probe = () => ({ ok: true, duration: 30, width: 1280, height: 720 });

const { createVideoService } = await import('../plugins/dsh-genzai-sim-agi/lib/video-service.js');
const { createVideoHandler, createVideoLibraryHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/video.js');
const {
  searchLibrary, scanLocal, addFromWatch, tagLibraryItem, collectLibraryItem,
  createLibraryCollection, removeLibraryItem, libraryStats,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/library.mjs');

write(path.join(VIDEOS, 'a.mp4'), 'a');
write(path.join(VIDEOS, 'b.mp4'), 'b');
write(path.join(VIDEOS, 'a.json'), JSON.stringify({ title: 'A 片', tags: ['AI歌'], note: 'hello' }));

const libraryApi = {
  searchLibrary: (query) => searchLibrary(query),
  scanVideoLibrary: () => scanLocal({ probe, ffmpeg: 'ffmpeg', now: () => FIXED }),
  addWatchToLibrary: (bvid) => addFromWatch(bvid, {
    now: () => FIXED,
    rows: [{ at: '2026-12-06T02:00:00.000Z', bvid, title: 'B站 片', duration: 25 }],
  }),
  tagLibraryItem: (id, tags, opts) => tagLibraryItem(id, tags, { now: () => FIXED, ...opts }),
  collectLibraryItem: (id, collection) => collectLibraryItem(id, collection, { now: () => FIXED }),
  createLibraryCollection: (name) => createLibraryCollection(name, { now: () => FIXED }),
  removeLibraryItem: (id) => removeLibraryItem(id, { now: () => FIXED }),
  libraryStats: () => libraryStats(),
};
const sidecar = {
  localStatus: () => ({}), health: async () => ({ ok: false }),
  start: async () => ({ ok: false }), stop: async () => ({ ok: true }), post: async () => ({ ok: false }),
};
const service = createVideoService({
  stateDir: path.join(DATA, 'state'),
  QQBOT_ROOT: path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  readUnified: () => ({ config: {} }),
  saveUnified: () => ({}),
  fileStamp: () => null,
  isStale: () => false,
  execFile: () => {},
  fetchImpl: async () => { throw new Error('no network'); },
  sidecar,
  libraryApi,
  now: () => FIXED,
});

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw;
}
const videoHandler = createVideoHandler({ json, readBody, pluginLog: () => {}, video: service });
const libraryHandler = createVideoLibraryHandler({ json, video: service });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/video/library') return await libraryHandler(req, res, url);
    if (url.pathname === '/video') return await videoHandler(req, res, url);
    json(res, 404, { ok: false, error: 'not found' });
  } catch (error) {
    json(res, 500, { ok: false, error: String(error?.message ?? error) });
  }
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function get(query = '') {
  const res = await fetch(`${base}/video/library${query}`);
  return { status: res.status, body: await res.json() };
}
async function post(body) {
  const res = await fetch(`${base}/video`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

try {
  // 1) scan + GET list
  {
    const scan = await post({ action: 'library-scan' });
    ok(scan.status === 200 && scan.body.ok === true && scan.body.added === 2, 'POST library-scan 新增 2 条', JSON.stringify(scan.body));
    const list = await get();
    ok(list.status === 200 && list.body.ok === true && list.body.items.length === 2, 'GET /video/library 返回 items');
    ok(typeof list.body.root === 'string' && Array.isArray(list.body.collections), 'GET 片库含 root/collections');
    ok(list.body.items.some((item) => item.title === 'A 片' && item.tags.includes('AI歌')), 'GET 片库含 sidecar 标签');
    ok(!JSON.stringify(list.body).includes('token') && !JSON.stringify(list.body).includes('apiKey'), 'GET 不泄露 token/key');
  }

  // 2) GET 过滤 + 校验
  {
    const q = await get('?q=A%20%E7%89%87');
    ok(q.body.ok === true && q.body.items.length === 1, 'GET q 过滤');
    const tag = await get('?tag=ai%E6%AD%8C');
    ok(tag.body.items.length === 1, 'GET tag 过滤（大小写不敏感）');
    const kind = await get('?kind=bili');
    ok(kind.body.ok === true && kind.body.items.length === 0, 'GET kind=bili 空');
    const badKind = await get('?kind=x');
    ok(badKind.status === 400 && badKind.body.code === 'LIBRARY_ID', 'GET kind 非法 → 400');
    const longQ = await get(`?q=${'x'.repeat(201)}`);
    ok(longQ.status === 400 && longQ.body.code === 'LIBRARY_ID', 'GET q 超长 → 400');
    const method = await fetch(`${base}/video/library`, { method: 'POST' });
    ok(method.status === 405, 'GET-only 路由拒绝 POST');
  }

  // 3) tag / collection / collect
  {
    const list = await get();
    const first = list.body.items[0];
    const tag = await post({ action: 'library-tag', id: first.id, tags: ['旅途'] });
    ok(tag.status === 200 && tag.body.ok === true && tag.body.tags.includes('旅途'), 'POST library-tag 新增标签');
    const tagSet = await post({ action: 'library-tag', id: first.id, tags: ['只留这个'], mode: 'set' });
    ok(tagSet.body.ok === true && tagSet.body.tags.join(',') === '只留这个', 'POST library-tag mode=set');
    const badTag = await post({ action: 'library-tag', id: first.id, tags: ['x'.repeat(41)] });
    ok(badTag.status === 400 && badTag.body.code === 'LIBRARY_ID', 'POST tag 超长 → 400');
    const badMode = await post({ action: 'library-tag', id: first.id, tags: ['x'], mode: 'bad' });
    ok(badMode.status === 400 && badMode.body.code === 'LIBRARY_ID', 'POST tag mode 非法 → 400');

    const col = await post({ action: 'library-collection', name: '周末看' });
    ok(col.status === 200 && col.body.ok === true && col.body.collection.name === '周末看', 'POST 新建合集');
    const dup = await post({ action: 'library-collection', name: '周末看' });
    ok(dup.body.ok === true && dup.body.duplicate === true, 'POST 同名合集不重复建');
    const collect = await post({ action: 'library-collect', id: first.id, collection: '周末看' });
    ok(collect.status === 200 && collect.body.ok === true && collect.body.collection.items.includes(first.id), 'POST collect');
    const byCol = await get('?collection=%E5%91%A8%E6%9C%AB%E7%9C%8B');
    ok(byCol.body.items.length === 1, 'GET 按合集名过滤');
    const badCol = await post({ action: 'library-collect', id: first.id, collection: '不存在' });
    ok(badCol.body.ok === false && badCol.body.code === 'LIBRARY_COLLECTION', 'collect 不存在的合集 → LIBRARY_COLLECTION');
    const emptyName = await post({ action: 'library-collection', name: '' });
    ok(emptyName.status === 400 && emptyName.body.code === 'LIBRARY_COLLECTION', 'POST 空合集名 → 400');
  }

  // 4) add-watch / remove
  {
    const bad = await post({ action: 'library-add-watch', bvid: 'bad' });
    ok(bad.status === 400 && bad.body.code === 'LIBRARY_ID', 'POST add-watch 非法 BV → 400');
    const add = await post({ action: 'library-add-watch', bvid: 'BV1YheXzrEAw' });
    ok(add.status === 200 && add.body.ok === true && add.body.added === true, 'POST add-watch 收 B站 片');
    const bili = await get('?kind=bili');
    ok(bili.body.items.length === 1 && bili.body.items[0].title === 'B站 片', 'GET 看到 B站 条目');

    const local = (await get('?kind=local')).body.items.find((item) => item.file === 'videos/b.mp4');
    const rem = await post({ action: 'library-remove', id: local.id });
    ok(rem.status === 200 && rem.body.ok === true && rem.body.trash === 'file', 'POST remove 本地进回收站');
    ok(!fs.existsSync(path.join(VIDEOS, 'b.mp4')) && fs.existsSync(rem.body.movedTo), 'remove 真的移动文件');
    const remBili = await post({ action: 'library-remove', id: 'lib-b-BV1YheXzrEAw' });
    ok(remBili.body.ok === true && remBili.body.trash === 'metadata', 'POST remove B站 只写元数据');
    const missing = await post({ action: 'library-remove', id: 'nope' });
    ok(missing.body.ok === false && missing.body.code === 'LIBRARY_NOT_FOUND', 'POST remove 不存在 → LIBRARY_NOT_FOUND');
    const noId = await post({ action: 'library-remove' });
    ok(noId.status === 400 && noId.body.code === 'LIBRARY_ID', 'POST remove 缺 id → 400');
  }

  // 5) stats / 错误透传 / 未知动作 / 404 / 405
  {
    const stats = await post({ action: 'library-stats' });
    ok(stats.status === 400 && stats.body.ok === false && stats.body.code === 'VIDEO_ACTION', 'library-stats 不在 ACTIONS → 400');
    const unknown = await post({ action: 'nope' });
    ok(unknown.status === 400 && unknown.body.code === 'VIDEO_ACTION', '未知 action → 400 VIDEO_ACTION');
    const notFound = await fetch(`${base}/video/libraryx`);
    ok(notFound.status === 404, '未知路径 404');
    const method = await fetch(`${base}/video`, { method: 'PUT' });
    ok(method.status === 405, 'PUT /video → 405');
    const noBody = await fetch(`${base}/video`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    ok(noBody.status === 400, '坏 JSON body → 400');

    const apiSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/routes/api.js', import.meta.url), 'utf8');
    ok(apiSrc.includes("exact('video/library', h.videoLibrary)"), 'api.js 注册 /video/library');
    const regSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/routes/register.js', import.meta.url), 'utf8');
    ok(regSrc.includes('createVideoLibraryHandler') && regSrc.includes('videoLibrary: videoLibraryHandler'), 'register.js 装配片库 handler');

    // 坏 library.json：GET 回 200 + ok:false + LIBRARY_READ（页面 toast 契约），不改文件。
    const corrupt = '{bad json';
    write(LIB, corrupt);
    const badRead = await get();
    ok(badRead.status === 200 && badRead.body.ok === false && badRead.body.code === 'LIBRARY_READ', '坏片库 JSON → 200 + LIBRARY_READ');
    ok(fs.readFileSync(LIB, 'utf8') === corrupt, '坏片库 JSON 不被覆盖');
    const scanBad = await post({ action: 'library-scan' });
    ok(scanBad.body.ok === false && scanBad.body.code === 'LIBRARY_READ', '坏 JSON 时 scan 也报 LIBRARY_READ');
    write(LIB, JSON.stringify({ version: 1, updatedAt: '2026-12-06T03:00:00.000Z', items: [], collections: [], scans: { lastAt: 0, found: 0, added: 0 } }));
    ok((await get()).body.ok === true, '恢复空片库后 GET ok');
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  console.log(`临时数据根：${DATA}`);
  if (DATA.startsWith(TMP_GUARD)) fs.rmSync(DATA, { recursive: true, force: true });
  else console.error(`拒绝删除越界临时目录：${DATA}`);
}

if (process.exitCode) console.error(`\n❌ test-video-library-route 失败（通过 ${passed} 项）`);
else console.log(`\n✅ test-video-library-route: ${passed} 项断言通过`);
