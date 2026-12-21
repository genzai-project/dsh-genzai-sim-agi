#!/usr/bin/env node
/**
 * 标签：gate（临时数据根 + 本机 HTTP；不碰真实 data/、不启动 DSH）
 *
 * P54-R7：`GET /video/media?path=` 只读媒体服务。
 *
 * 钉住：
 *   · 只允许 `<数据根>/video/{clips,qa,trash}` 内的普通文件；按扩展名给 mime；
 *   · 拒绝 `..`、绝对路径/盘符/UNC、白名单根外、目录、控制字符/URL；
 *   · 404/403/415 都用统一 `{ok:false,code,error,hint}`；
 *   · 不列目录、不回内部绝对路径；GET/HEAD 200 + Content-Length/Cache-Control/nosniff；
 *   · POST 405；api.js/register.js 已装配。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_GUARD = path.join(os.tmpdir(), 'genzai-video-media-route-');
const DATA = fs.mkdtempSync(TMP_GUARD);
if (!DATA.startsWith(TMP_GUARD)) throw new Error(`临时目录越界：${DATA}`);
const VIDEO = path.join(DATA, 'video');
const CLIP = path.join(VIDEO, 'clips', 'clip-0123456789');
const QA = path.join(VIDEO, 'qa', 'abc123');
const TRASH = path.join(VIDEO, 'trash', '20261206');
for (const dir of [CLIP, QA, TRASH]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(CLIP, 'clip.mp4'), Buffer.from('fake-mp4-bytes'));
fs.writeFileSync(path.join(CLIP, 'cover.jpg'), Buffer.from('fake-jpg'));
fs.writeFileSync(path.join(QA, 'frame-00-15.png'), Buffer.from('fake-png'));
fs.writeFileSync(path.join(TRASH, 'old.mp4'), Buffer.from('trash-mp4'));
fs.writeFileSync(path.join(CLIP, 'notes.txt'), 'not-media');
fs.mkdirSync(path.join(VIDEO, 'clips', 'folder.mp4'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exitCode = 1;
}

const { createVideoMediaHandler, resolveVideoMediaPath } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/video-media.js');

// ── 1. 纯解析：合法路径 / mime ──────────────────────────────────────────────
{
  const clip = resolveVideoMediaPath(DATA, 'clips/clip-0123456789/clip.mp4');
  ok(clip.ok === true && clip.mime === 'video/mp4', '合法 clip → video/mp4', JSON.stringify(clip));
  ok(clip.rel === 'clips/clip-0123456789/clip.mp4', '返回相对路径（不回绝对路径）');
  const cover = resolveVideoMediaPath(DATA, 'clips/clip-0123456789/cover.jpg');
  ok(cover.ok === true && cover.mime === 'image/jpeg', '封面 jpg → image/jpeg');
  const frame = resolveVideoMediaPath(DATA, 'qa/abc123/frame-00-15.png');
  ok(frame.ok === true && frame.mime === 'image/png', 'qa 帧 png → image/png');
  const trash = resolveVideoMediaPath(DATA, 'trash/20261206/old.mp4');
  ok(trash.ok === true && trash.mime === 'video/mp4', '回收站只读 mp4 → video/mp4');
  const head = resolveVideoMediaPath(DATA, 'clips\\clip-0123456789\\clip.mp4');
  ok(head.ok === true, '反斜杠相对路径也接受');
}

// ── 2. 根守门：穿越 / 绝对路径 / 根外 / 类型 ────────────────────────────────
{
  const cases = [
    ['', 'VIDEO_MEDIA_PATH', 400, '空 path'],
    ['../secret.txt', 'VIDEO_MEDIA_TRAVERSAL', 403, '.. 穿越'],
    ['clips/../../secret.txt', 'VIDEO_MEDIA_TRAVERSAL', 403, '中间 .. 穿越'],
    ['C:\\Windows\\win.ini', 'VIDEO_MEDIA_ABSOLUTE', 403, '盘符绝对路径'],
    ['/etc/passwd', 'VIDEO_MEDIA_ABSOLUTE', 403, 'POSIX 绝对路径'],
    ['\\\\server\\share\\x.mp4', 'VIDEO_MEDIA_ABSOLUTE', 403, 'UNC'],
    ['https://example.com/a.mp4', 'VIDEO_MEDIA_PATH', 400, 'URL'],
    ['videos/a.mp4', 'VIDEO_MEDIA_OUTSIDE', 403, '非白名单根'],
    ['shots/a.jpg', 'VIDEO_MEDIA_OUTSIDE', 403, 'shots 不在白名单'],
    ['clips/notes.txt', 'VIDEO_MEDIA_TYPE', 415, '非媒体扩展名'],
    ['clips/clip-0123456789/missing.jpg', 'VIDEO_MEDIA_NOT_FOUND', 404, '文件不存在'],
    ['clips/folder.mp4', 'VIDEO_MEDIA_NOT_FILE', 404, '目录不是普通文件'],
    ['clips/clip-0123456789/clip.mp4\u0000.jpg', 'VIDEO_MEDIA_PATH', 400, '控制字符'],
  ];
  for (const [input, code, status, label] of cases) {
    const result = resolveVideoMediaPath(DATA, input);
    ok(result.ok === false && result.code === code && result.status === status, `${label} → ${code}/${status}`, JSON.stringify(result));
  }
  const noRoot = resolveVideoMediaPath('', 'clips/x.mp4');
  ok(noRoot.ok === false && noRoot.code === 'VIDEO_MEDIA_ROOT' && noRoot.status === 500, '没有数据根 → VIDEO_MEDIA_ROOT');
}

// ── 3. HTTP handler：GET/HEAD/405/统一错误 ──────────────────────────────────
const handler = createVideoMediaHandler({ json: (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}, dataRoot: DATA, pluginLog: () => {} });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/video/media') return handler(req, res, url);
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function call(query = '', method = 'GET') {
  const res = await fetch(`${base}/video/media${query}`, { method });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, body };
}

try {
  const get = await call('?path=clips%2Fclip-0123456789%2Fclip.mp4');
  ok(get.status === 200 && get.text === 'fake-mp4-bytes', 'GET 合法文件 200 + 内容');
  ok(get.headers.get('content-type') === 'video/mp4', 'GET Content-Type 正确');
  ok(get.headers.get('content-length') === String(Buffer.byteLength('fake-mp4-bytes')), 'GET Content-Length 正确');
  ok(get.headers.get('cache-control') === 'no-store' && get.headers.get('x-content-type-options') === 'nosniff', 'GET 安全头');
  ok(!get.text.includes(DATA), '响应体不包含内部绝对路径（媒体是字节流）');

  const head = await call('?path=clips%2Fclip-0123456789%2Fcover.jpg', 'HEAD');
  ok(head.status === 200 && head.text === '', 'HEAD 200 + 空 body');
  ok(head.headers.get('content-type') === 'image/jpeg', 'HEAD Content-Type 正确');

  const bad = await call('?path=..%2Fsecret.txt');
  ok(bad.status === 403 && bad.body?.ok === false && bad.body?.code === 'VIDEO_MEDIA_TRAVERSAL' && bad.body?.hint, '越界 → 403 + 统一错误 + hint');

  const missing = await call('?path=clips%2Fclip-0123456789%2Fmissing.jpg');
  ok(missing.status === 404 && missing.body?.code === 'VIDEO_MEDIA_NOT_FOUND', '不存在 → 404 统一错误');

  const type = await call('?path=clips%2Fnotes.txt');
  ok(type.status === 415 && type.body?.code === 'VIDEO_MEDIA_TYPE', '非媒体 → 415 统一错误');

  const noPath = await call('');
  ok(noPath.status === 400 && noPath.body?.code === 'VIDEO_MEDIA_PATH', '缺 path → 400');

  const post = await call('?path=clips%2Fclip-0123456789%2Fclip.mp4', 'POST');
  ok(post.status === 405 && post.body?.code === 'VIDEO_MEDIA_METHOD', 'POST → 405');

  const absolute = await call(`?path=${encodeURIComponent('C:\\Windows\\win.ini')}`);
  ok(absolute.status === 403 && absolute.body?.code === 'VIDEO_MEDIA_ABSOLUTE', '绝对路径 → 403');
  ok(!JSON.stringify(absolute.body).includes('C:\\Windows'), '错误响应不回显绝对路径');
} finally {
  await new Promise((resolve) => server.close(resolve));
}

// ── 4. 装配 ────────────────────────────────────────────────────────────────
{
  const api = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/routes/api.js'), 'utf8');
  const register = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/routes/register.js'), 'utf8');
  ok(api.includes("exact('video/media', h.videoMedia)"), 'api.js 注册 /video/media');
  ok(register.includes('createVideoMediaHandler') && register.includes('videoMedia: videoMediaHandler'), 'register.js 装配媒体 handler');
  ok(register.includes('dataRoot: deps.DATA_HOME'), '媒体 handler 使用宿主数据根');
}

console.log(`将删除临时目录：${DATA}`);
if (DATA.startsWith(TMP_GUARD)) fs.rmSync(DATA, { recursive: true, force: true });
else console.error(`拒绝删除越界临时目录：${DATA}`);

if (process.exitCode) console.error(`\n❌ test-video-media-route 失败（通过 ${passed} 项）`);
else console.log(`\n✅ test-video-media-route：${passed} 项断言通过`);
