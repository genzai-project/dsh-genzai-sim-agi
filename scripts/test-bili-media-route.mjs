// P49-R6：B站 媒体服务（/bili/media）——根守门/穿越/符号链接/扩展名/8MB 上限/HEAD。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createBiliMediaHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/bili-media.js';
import { resolveMediaPath, MEDIA_MAX_BYTES } from '../plugins/dsh-genzai-sim-agi/lib/bili-media-service.js';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-media-'));
const dataRoot = path.join(tmp, 'data');
const shots = path.join(dataRoot, 'shots', 'video');
const videos = path.join(dataRoot, 'videos');
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(videos, { recursive: true });

const board = path.join(shots, 'BV-test-board.jpg');
fs.writeFileSync(board, PNG);
const subs = path.join(shots, 'BV-test-subs.jpg');
fs.writeFileSync(subs, PNG);
const indexFile = path.join(shots, 'BV-test-index.txt');
fs.writeFileSync(indexFile, '【分镜清单】\n第 1 格 00:00–00:05\n', 'utf8');
const jsonFile = path.join(videos, 'meta.json');
fs.writeFileSync(jsonFile, '{"ok":true}', 'utf8');
// P53-R4：新根文件也必须能读（新根优先、旧根兼容）。
const newShots = path.join(dataRoot, 'video', 'shots', 'video');
const newVideos = path.join(dataRoot, 'video', 'videos');
fs.mkdirSync(newShots, { recursive: true });
fs.mkdirSync(newVideos, { recursive: true });
const newBoard = path.join(newShots, 'BV-new-board.jpg');
fs.writeFileSync(newBoard, PNG);
const newJson = path.join(newVideos, 'new-meta.json');
fs.writeFileSync(newJson, '{"ok":true}', 'utf8');
const outside = path.join(tmp, 'outside.jpg');
fs.writeFileSync(outside, PNG);
const secret = path.join(dataRoot, 'characters', 'char-1', 'watch-history.jsonl');
fs.mkdirSync(path.dirname(secret), { recursive: true });
fs.writeFileSync(secret, '{"title":"secret"}', 'utf8');

function makeRes() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  res.status = 0;
  res.headers = {};
  res.writeHead = (code, headers) => { res.status = code; res.headers = headers || {}; };
  res.body = () => Buffer.concat(chunks);
  return res;
}
const finish = (res) => new Promise((resolve) => {
  if (res.writableFinished) { resolve(); return; }
  res.on('finish', resolve);
  res.on('error', resolve);
});

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
const handler = createBiliMediaHandlers({ json, readBody: async () => '', pluginLog: () => {}, dataRoot });
const get = async (search) => {
  const res = makeRes();
  const url = new URL(`http://x/dsh-genzai-sim-agi/api/bili/media${search}`);
  await handler.media({ method: 'GET', headers: {} }, res, url);
  return res;
};

try {
  // 1) 纯解析：相对/绝对都在根里
  {
    const rel = resolveMediaPath(dataRoot, 'shots/video/BV-test-board.jpg');
    ok(rel.ok === true && rel.mime === 'image/jpeg' && rel.size === PNG.length, '相对路径可解析');
    const abs = resolveMediaPath(dataRoot, board);
    ok(abs.ok === true && path.resolve(abs.file).toLowerCase() === path.resolve(board).toLowerCase(), '绝对路径可解析');
    const txt = resolveMediaPath(dataRoot, 'shots/video/BV-test-index.txt');
    ok(txt.ok === true && txt.mime.startsWith('text/plain'), 'txt 可读');
    const jsonInVideos = resolveMediaPath(dataRoot, 'videos/meta.json');
    ok(jsonInVideos.ok === true && jsonInVideos.mime.startsWith('application/json'), 'videos 里的 json 可读');
    const newRel = resolveMediaPath(dataRoot, 'video/shots/video/BV-new-board.jpg');
    ok(newRel.ok === true && newRel.mime === 'image/jpeg', '新根相对路径可读');
    const newAbs = resolveMediaPath(dataRoot, newBoard);
    ok(newAbs.ok === true && path.resolve(newAbs.file).toLowerCase() === path.resolve(newBoard).toLowerCase(), '新根绝对路径可读');
    const newJsonInVideos = resolveMediaPath(dataRoot, 'video/videos/new-meta.json');
    ok(newJsonInVideos.ok === true, '新根 videos 里的 json 可读');
  }

  // 2) 穿越/越界/扩展名/不存在
  {
    const trav = resolveMediaPath(dataRoot, 'shots/../characters/x.txt');
    ok(trav.ok === false && trav.code === 'BILI_MEDIA_TRAVERSAL', '.. 穿越被拒');
    const travAbs = resolveMediaPath(dataRoot, path.join(dataRoot, 'shots', '..', 'characters', 'x.txt'));
    ok(travAbs.ok === false, '绝对路径里的 .. 也被拒');
    const out = resolveMediaPath(dataRoot, outside);
    ok(out.ok === false && out.code === 'BILI_MEDIA_OUTSIDE' && out.status === 403, '根外绝对路径 403');
    const character = resolveMediaPath(dataRoot, secret);
    ok(character.ok === false && character.code === 'BILI_MEDIA_OUTSIDE', '角色目录不经过媒体接口');
    const bad = resolveMediaPath(dataRoot, 'shots/video/x.exe');
    ok(bad.ok === false && bad.code === 'BILI_MEDIA_EXT', '非白名单扩展被拒');
    const jpeg = resolveMediaPath(dataRoot, 'shots/video/x.jpeg');
    ok(jpeg.ok === false && jpeg.code === 'BILI_MEDIA_EXT', 'jpeg 不在白名单（按 P49 计划只收 jpg/png/txt/json）');
    const missing = resolveMediaPath(dataRoot, 'shots/video/nope.jpg');
    ok(missing.ok === false && missing.code === 'BILI_MEDIA_NOT_FOUND', '不存在 404');
    const empty = resolveMediaPath(dataRoot, '');
    ok(empty.ok === false && empty.code === 'BILI_MEDIA_PATH', '缺 path 400');
    const url = resolveMediaPath(dataRoot, 'file:///C:/Windows/win.ini');
    ok(url.ok === false && url.code === 'BILI_MEDIA_PATH', 'URL 被拒');
  }

  // 3) >8MB 拒绝（在根里也不行）
  {
    const huge = path.join(shots, 'huge.jpg');
    const fd = fs.openSync(huge, 'w');
    fs.writeSync(fd, Buffer.alloc(MEDIA_MAX_BYTES + 1));
    fs.closeSync(fd);
    const res = resolveMediaPath(dataRoot, huge);
    ok(res.ok === false && res.code === 'BILI_MEDIA_TOO_LARGE' && res.status === 413, '超过 8MB 413');
    fs.unlinkSync(huge);
  }

  // 4) 符号链接出根：链接本身不服务；真实路径不在根里 → 403
  {
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(shots, 'link-out.jpg'));
      linked = true;
    } catch {}
    if (linked) {
      const res = resolveMediaPath(dataRoot, 'shots/video/link-out.jpg');
      ok(res.ok === false && res.code === 'BILI_MEDIA_LINK_OUTSIDE' && res.status === 403, '符号链接出根 403');
      const httpRes = await get(`?path=${encodeURIComponent('shots/video/link-out.jpg')}`);
      ok(httpRes.status === 403, 'HTTP 层符号链接出根 403');
      ok(JSON.parse(httpRes.body().toString()).code === 'BILI_MEDIA_LINK_OUTSIDE', 'HTTP 层给 LINK_OUTSIDE');
    } else {
      ok(true, '本机不允许建符号链接，跳过链接出根用例');
    }
  }

  // 5) HTTP：GET/HEAD/405/404
  {
    const res = await get(`?path=${encodeURIComponent('shots/video/BV-test-board.jpg')}`);
    await finish(res);
    ok(res.status === 200, 'GET 200');
    ok(res.headers['Content-Type'] === 'image/jpeg' && res.headers['Cache-Control'] === 'no-store', 'GET 头：image/jpeg + no-store');
    ok(Number(res.headers['Content-Length']) === PNG.length && res.body().equals(PNG), 'GET 正文');
    ok(res.headers['X-Content-Type-Options'] === 'nosniff', 'GET 带 nosniff');

    const head = makeRes();
    await handler.media({ method: 'HEAD', headers: {} }, head, new URL(`http://x/api/bili/media?path=${encodeURIComponent('shots/video/BV-test-board.jpg')}`));
    await finish(head);
    ok(head.status === 200 && head.body().length === 0 && Number(head.headers['Content-Length']) === PNG.length, 'HEAD 只回头');

    const txt = await get(`?path=${encodeURIComponent(path.join(shots, 'BV-test-index.txt'))}`);
    await finish(txt);
    ok(txt.status === 200 && txt.body().toString().includes('第 1 格'), '绝对路径的 txt 正文');

    const postRes = makeRes();
    await handler.media({ method: 'POST', headers: {} }, postRes, new URL('http://x/api/bili/media?path=x.jpg'));
    ok(postRes.status === 405, 'POST 405');

    const missing = await get('?path=shots%2Fvideo%2Fnope.jpg');
    ok(missing.status === 404 && JSON.parse(missing.body().toString()).code === 'BILI_MEDIA_NOT_FOUND', '不存在 404 JSON');

    const outsideRes = await get(`?path=${encodeURIComponent(outside)}`);
    ok(outsideRes.status === 403, '根外 HTTP 403');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-bili-media-route：${pass} 项通过`);
