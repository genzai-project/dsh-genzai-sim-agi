// P43-R6：画画文件服务（id 解析/缩略图/Range/路径守卫/鉴权前置由 route 保证）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createPaintMediaHandler, parseByteRange } from '../plugins/dsh-genzai-sim-agi/lib/routes/paint-media.js';
import { createPaintLibraryService } from '../plugins/dsh-genzai-sim-agi/lib/paint-library-service.js';
import { paintMediaId } from '../src/paint-library.js';
import { savePaintReference } from '../src/paint-inbox.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-media-route-'));
const output = path.join(tmp, 'out');
const inbox = path.join(tmp, 'inbox');
const stateDir = path.join(tmp, 'state');
const now = new Date(2026, 10, 30, 16, 0, 0).getTime();
const config = { subsystems: { paint: { outputDir: output, inboxDir: inbox, libraryPageSize: 40 } } };

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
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
function finish(res) {
  return new Promise((resolve) => {
    if (res.writableFinished) { resolve(); return; }
    res.on('finish', resolve);
    res.on('error', resolve);
  });
}

const day = path.join(output, '2026-11-30');
fs.mkdirSync(day, { recursive: true });
const imageFile = path.join(day, '小测_001.png');
fs.writeFileSync(imageFile, PNG);
fs.writeFileSync(`${imageFile}.json`, JSON.stringify({
  version: 2, mediaType: 'image', kind: 'image', model: 'image-qwen21', prompt: '一只猫',
  width: 1, height: 1, at: new Date(now).toISOString(), mime: 'image/png',
}));
const ref = savePaintReference({ buffer: PNG, filename: '参考.png', source: 'QQ', character: '小测', config, now });
ok(ref.ok === true, '准备参考图');

let thumbCalls = 0;
const library = createPaintLibraryService({
  stateDir,
  getConfig: () => config,
  pluginLog: () => {},
  now: () => now,
  ffmpeg: 'ffmpeg-fake',
  run: (_bin, args) => {
    thumbCalls += 1;
    fs.writeFileSync(args[args.length - 1], Buffer.from('fake-jpg'));
    return '';
  },
});
const handler = createPaintMediaHandler({ library, json, pluginLog: () => {} });
const libPage = library.query({ pageSize: 40 });
ok(libPage.total === 1, '作品库有 1 条成片');
const imageId = libPage.items[0].id;
const refItem = library.references({ pageSize: 24 }).items[0];

try {
  // 1) Range 解析纯函数
  {
    ok(parseByteRange('', 10).range === null, '无 Range 不切片');
    const a = parseByteRange('bytes=0-1', 10).range;
    ok(a.start === 0 && a.end === 1 && a.length === 2, 'Range 0-1');
    const b = parseByteRange('bytes=5-', 10).range;
    ok(b.start === 5 && b.end === 9, 'Range 到结尾');
    const c = parseByteRange('bytes=-4', 10).range;
    ok(c.start === 6 && c.end === 9, 'Range 末尾 4 字节');
    const d = parseByteRange('bytes=9-99', 10).range;
    ok(d.start === 9 && d.end === 9, 'Range 终点超界夹紧');
    ok(parseByteRange('bytes=10-', 10).ok === false, '起点越界 416');
    ok(parseByteRange('bytes=5-2', 10).ok === false, '终点小于起点 416');
    ok(parseByteRange('items=0-1', 10).ok === false, '不是 bytes 416');
    ok(parseByteRange('bytes=0-1', 0).ok === false, '空文件 416');
  }

  // 2) 整文件 + Range + HEAD
  {
    const res = makeRes();
    await handler({ method: 'GET', headers: {} }, res, new URL(`http://x/api/paint/media?id=${imageId}&variant=full`));
    await finish(res);
    ok(res.status === 200, 'full 200');
    ok(res.headers['Content-Type'] === 'image/png' && res.headers['Accept-Ranges'] === 'bytes', 'full 头');
    ok(Number(res.headers['Content-Length']) === PNG.length && res.body().equals(PNG), 'full 正文');

    const partial = makeRes();
    await handler({ method: 'GET', headers: { range: 'bytes=0-1' } }, partial, new URL(`http://x/api/paint/media?id=${imageId}`));
    await finish(partial);
    ok(partial.status === 206 && partial.headers['Content-Range'] === `bytes 0-1/${PNG.length}`, 'Range 206 + Content-Range');
    ok(partial.body().length === 2 && partial.body().equals(PNG.subarray(0, 2)), 'Range 只回 2 字节');

    const invalid = makeRes();
    await handler({ method: 'GET', headers: { range: 'bytes=999-' } }, invalid, new URL(`http://x/api/paint/media?id=${imageId}`));
    await finish(invalid);
    ok(invalid.status === 416, '非法 Range 416');

    const head = makeRes();
    await handler({ method: 'HEAD', headers: {} }, head, new URL(`http://x/api/paint/media?id=${imageId}`));
    await finish(head);
    ok(head.status === 200 && head.body().length === 0 && Number(head.headers['Content-Length']) === PNG.length,
      'HEAD 只回头');
  }

  // 3) 缩略图：懒生成到 data/paint/thumbs
  {
    const res = makeRes();
    await handler({ method: 'GET', headers: {} }, res, new URL(`http://x/api/paint/media?id=${imageId}&variant=thumb`));
    await finish(res);
    ok(res.status === 200 && res.headers['Content-Type'] === 'image/jpeg', 'thumb 200 image/jpeg');
    ok(thumbCalls === 1 && res.body().toString() === 'fake-jpg', 'thumb 走 ffmpeg');
    ok(fs.existsSync(path.join(stateDir, 'paint', 'thumbs', `${imageId}.jpg`)), 'thumb 缓存在 data/paint/thumbs');
    const again = makeRes();
    await handler({ method: 'GET', headers: {} }, again, new URL(`http://x/api/paint/media?id=${imageId}&variant=thumb`));
    await finish(again);
    ok(thumbCalls === 1, '第二次用缓存不再跑 ffmpeg');
  }

  // 4) 参考图也能按 id 读 + 出缩略图
  {
    const res = makeRes();
    await handler({ method: 'GET', headers: {} }, res, new URL(`http://x/api/paint/media?id=${refItem.id}&variant=full`));
    await finish(res);
    ok(res.status === 200 && res.body().equals(PNG), '参考图 full 可读');
    const thumb = makeRes();
    await handler({ method: 'GET', headers: {} }, thumb, new URL(`http://x/api/paint/media?id=${refItem.id}&variant=thumb`));
    await finish(thumb);
    ok(thumb.status === 200 && thumbCalls === 2, '参考图缩略图');
  }

  // 5) 坏 id / 缺 id / 方法不对 / 路径守卫
  {
    const forged = makeRes();
    await handler({ method: 'GET', headers: {} }, forged, new URL('http://x/api/paint/media?id=out_00000000000000000000'));
    await finish(forged);
    ok(forged.status === 404 && JSON.parse(forged.body().toString()).code === 'PAINT_MEDIA_NOT_FOUND', '假 id 404');
    const noId = makeRes();
    await handler({ method: 'GET', headers: {} }, noId, new URL('http://x/api/paint/media'));
    await finish(noId);
    ok(noId.status === 404 && JSON.parse(noId.body().toString()).code === 'PAINT_MEDIA_ID', '缺 id 404');
    const post = makeRes();
    await handler({ method: 'POST', headers: {} }, post, new URL('http://x/api/paint/media?id=x'));
    await finish(post);
    ok(post.status === 405 && JSON.parse(post.body().toString()).code === 'PAINT_MEDIA_METHOD', 'POST 405');

    // 索引被篡改成目录外路径 → realpath 守卫拒绝
    const outside = path.join(tmp, 'outside.png');
    fs.writeFileSync(outside, PNG);
    const indexPath = path.join(stateDir, 'paint', 'library.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index.items.push({ id: 'out_outside0000000000', path: outside, name: 'outside.png', mediaType: 'image', mime: 'image/png' });
    fs.writeFileSync(indexPath, JSON.stringify(index));
    const guarded = makeRes();
    await handler({ method: 'GET', headers: {} }, guarded, new URL('http://x/api/paint/media?id=out_outside0000000000'));
    await finish(guarded);
    ok(guarded.status === 403 && JSON.parse(guarded.body().toString()).code === 'PAINT_MEDIA_OUTSIDE', '目录外路径 403');
  }

  // 6) 符号链接/目录联接：扫描不进去，拿不到 id
  {
    const outsideDir = path.join(tmp, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideImage = path.join(outsideDir, '外.png');
    fs.writeFileSync(outsideImage, PNG);
    const link = path.join(day, 'link-outside');
    let linked = false;
    try {
      fs.symlinkSync(outsideDir, link, 'junction');
      linked = true;
    } catch {}
    if (linked) {
      const scan = library.refresh({ force: true });
      ok(scan.items.every((item) => !item.path.includes('link-outside')), '扫描跳过符号链接/联接目录');
      const resolved = library.resolveMedia(paintMediaId(outsideImage, 'out'), 'full');
      ok(resolved.ok === false && resolved.code === 'PAINT_MEDIA_NOT_FOUND', '目录外的图拿不到 id');
    } else {
      ok(true, '本机不允许建 junction，跳过符号链接用例');
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-media-route：${pass} 项通过`);
