// P49-R6：本地视频路由（列表/上传/重名/超限/非白名单/删除到回收站/撤回/缓存统计）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createBiliMediaHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/bili-media.js';
import { UPLOAD_MAX_BYTES } from '../plugins/dsh-genzai-sim-agi/lib/bili-media-service.js';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-videos-'));
const dataRoot = path.join(tmp, 'data');
// P53-R4：新根存在 → 上传/回收站写 data/video/videos；旧根只作读取回退。
const videosDir = path.join(dataRoot, 'video', 'videos');
const legacyVideosDir = path.join(dataRoot, 'videos');
const shotsDir = path.join(dataRoot, 'video', 'shots', 'video');
const legacyShotsDir = path.join(dataRoot, 'shots', 'video');
fs.mkdirSync(videosDir, { recursive: true });
fs.mkdirSync(legacyVideosDir, { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(legacyShotsDir, { recursive: true });
fs.writeFileSync(path.join(legacyVideosDir, 'legacy-only.mp4'), Buffer.from('old'));

function makeRes() {
  const res = { status: 0, body: null };
  res.writeHead = (status) => { res.status = status; };
  res.end = (text) => { try { res.body = text ? JSON.parse(String(text)) : null; } catch { res.body = String(text); } };
  res.destroy = () => {};
  return res;
}
const handler = createBiliMediaHandlers({
  json: (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); },
  readBody: async (req) => req.bodyText ?? '',
  pluginLog: () => {},
  dataRoot,
});
const urlOf = (search = '') => new URL(`http://x/dsh-genzai-sim-agi/api/bili/videos${search}`);

async function upload(name, bytes = Buffer.from('fake-mp4'), headers = {}) {
  const req = Readable.from([Buffer.from(bytes)]);
  req.method = 'POST';
  req.headers = {
    'content-type': 'application/octet-stream',
    'x-filename': encodeURIComponent(name),
    ...headers,
  };
  const res = makeRes();
  await handler.videos(req, res, urlOf());
  return res;
}
const postJson = async (fn, body) => {
  const req = { method: 'POST', headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify(body) };
  const res = makeRes();
  await fn(req, res);
  return res;
};
const getVideos = async (search = '') => {
  const res = makeRes();
  await handler.videos({ method: 'GET', headers: {} }, res, urlOf(search));
  return res;
};

try {
  // 1) 上传：中文名、原始字节、落到 data/videos
  {
    const res = await upload('测试 03s.mp4', Buffer.from('0123456789'));
    ok(res.status === 200 && res.body.ok === true, '上传 200');
    ok(res.body.item.name === '测试 03s.mp4' && res.body.item.size === 10, '上传返回名字/大小');
    ok(fs.existsSync(path.join(videosDir, '测试 03s.mp4')), '文件已落到 data/videos');
    ok(!fs.readdirSync(videosDir).some((name) => name.includes('.upload-')), '不残留 .upload 临时文件');
  }

  // 2) 重名自动 -2；不覆盖原文件
  {
    const res = await upload('测试 03s.mp4', Buffer.from('abcdefghij'));
    ok(res.status === 200 && res.body.renamed === true && res.body.item.name === '测试 03s-2.mp4', '重名自动加 -2');
    ok(fs.readFileSync(path.join(videosDir, '测试 03s.mp4'), 'utf8') === '0123456789', '原文件没被覆盖');
  }

  // 3) 扩展名白名单 / 空文件 / 超大 content-length / 文件名穿越
  {
    const ext = await upload('clip.txt', Buffer.from('x'));
    ok(ext.status === 400 && ext.body.code === 'BILI_UPLOAD_EXT', '非白名单扩展 400');
    const avi = await upload('clip.avi', Buffer.from('x'));
    ok(avi.status === 200 && avi.body.item.name === 'clip.avi', 'avi 在白名单');
    const empty = await upload('empty.mp4', Buffer.alloc(0));
    ok(empty.status === 400 && empty.body.code === 'BILI_UPLOAD_EMPTY', '空文件 400');

    const req = Readable.from([Buffer.from('x')]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/octet-stream', 'x-filename': 'big.mp4', 'content-length': String(UPLOAD_MAX_BYTES + 1) };
    const big = makeRes();
    await handler.videos(req, big, urlOf());
    ok(big.status === 413 && big.body.code === 'BILI_UPLOAD_TOO_LARGE', 'content-length 超 500MB 413');

    const traversal = await upload('..\\evil.mp4', Buffer.from('x'));
    ok(traversal.status === 400 && traversal.body.code === 'BILI_UPLOAD_NAME', '文件名带路径 400');
    const badChars = await upload('a:b.mp4', Buffer.from('x'));
    ok(badChars.status === 400 && badChars.body.code === 'BILI_UPLOAD_NAME', 'Windows 非法字符 400');
  }

  // 4) 列表：名字/大小/同名字幕；不递归、不跟链接
  {
    fs.writeFileSync(path.join(videosDir, '带字幕.mp4'), Buffer.from('1234'));
    fs.writeFileSync(path.join(videosDir, '带字幕.srt'), '1\n00:00:00,000 --> 00:00:01,000\n嗨\n', 'utf8');
    fs.mkdirSync(path.join(videosDir, '子目录'), { recursive: true });
    fs.writeFileSync(path.join(videosDir, '子目录', 'nested.mp4'), Buffer.from('x'));
    let linked = false;
    try {
      fs.writeFileSync(path.join(tmp, 'outside.mp4'), Buffer.from('x'));
      fs.symlinkSync(path.join(tmp, 'outside.mp4'), path.join(videosDir, 'link.mp4'), 'file');
      linked = true;
    } catch {}

    const res = await getVideos();
    ok(res.status === 200 && res.body.ok === true, '列表 200');
    const names = res.body.items.map((item) => item.name);
    ok(names.includes('带字幕.mp4') && names.includes('测试 03s.mp4'), '列表包含视频');
    ok(names.includes('legacy-only.mp4'), '旧根文件仍能读（新根优先、旧根补充）');
    const sub = res.body.items.find((item) => item.name === '带字幕.mp4');
    ok(sub.hasSubtitle === true && sub.subtitleExt === 'srt' && sub.size === 4, '列表带同名字幕');
    ok(!names.includes('nested.mp4'), '不递归子目录');
    if (linked) ok(!names.includes('link.mp4'), '列表跳过符号链接');
    else ok(true, '本机不允许建符号链接，跳过列表链接用例');
    ok(res.body.trash && typeof res.body.trash.files === 'number', '列表带回收站统计');
  }

  // 5) 删除：移到 .trash/<日期>/，原文件消失，返回可撤回路径
  {
    const res = await postJson(handler.videosDelete, { name: '带字幕.mp4' });
    ok(res.status === 200 && res.body.ok === true, '删除 200');
    ok(!fs.existsSync(path.join(videosDir, '带字幕.mp4')), '删除后原位置没有文件');
    ok(fs.existsSync(res.body.trashPath), '文件在回收站里');
    const rel = path.relative(videosDir, res.body.trashPath).split(path.sep).join('/');
    ok(rel.startsWith('.trash/') && /\.trash\/\d{4}-\d{2}-\d{2}\//.test(rel), '回收站按日期分目录');
    ok(res.body.undo && res.body.undo.body.path === res.body.trashPath, '返回撤回入口');
    ok(res.body.hint.includes('撤回'), '提示可撤回');

    const bad = await postJson(handler.videosDelete, { name: '..\\outside.mp4' });
    ok(bad.status === 400 && bad.body.code === 'BILI_VIDEOS_NAME', '删除不接受路径');
    const ghost = await postJson(handler.videosDelete, { name: '没有这个.mp4' });
    ok(ghost.status === 404 && ghost.body.code === 'BILI_VIDEOS_NOT_FOUND', '删不存在的文件 404');
  }

  // 6) 撤回：回收站 → data/videos（重名加序号）
  {
    const trashFile = fs.readdirSync(path.join(videosDir, '.trash'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(videosDir, '.trash', entry.name, '带字幕.mp4'))
      .find((file) => fs.existsSync(file));
    ok(Boolean(trashFile), '找到回收站文件');
    fs.writeFileSync(path.join(videosDir, '带字幕.mp4'), Buffer.from('existing'));
    const res = await postJson(handler.videosRestore, { path: trashFile });
    ok(res.status === 200 && res.body.ok === true, '撤回 200');
    ok(res.body.name === '带字幕-2.mp4' && fs.existsSync(path.join(videosDir, '带字幕-2.mp4')), '撤回重名自动加序号');
    ok(!fs.existsSync(trashFile), '回收站里不再有该文件');

    const outside = await postJson(handler.videosRestore, { path: path.join(tmp, 'outside.mp4') });
    ok(outside.status === 403 && outside.body.code === 'BILI_VIDEOS_RESTORE', '撤回根外路径 403');
  }

  // 7) 缓存：统计 scan-cache/shots/回收站；清理只删 scan-cache 的 json
  {
    const cacheDir = path.join(dataRoot, 'video', 'shots', 'scan-cache');
    const legacyCacheDir = path.join(dataRoot, 'shots', 'scan-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(legacyCacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'a.json'), '{"key":"a"}');
    fs.writeFileSync(path.join(cacheDir, 'b.json'), '{"key":"b"}');
    fs.writeFileSync(path.join(cacheDir, 'keep.txt'), '不是缓存');
    fs.writeFileSync(path.join(legacyCacheDir, 'c.json'), '{"key":"c"}');
    fs.writeFileSync(path.join(shotsDir, 'BV-board.jpg'), Buffer.from('img'));

    const res = makeRes();
    await handler.cache({ method: 'GET', headers: {} }, res);
    ok(res.status === 200 && res.body.scanCache.files === 3, '缓存统计 scan-cache 新旧合计 3 个 json');
    ok(res.body.shots.files >= 4 && res.body.shots.bytes > 0, '缓存统计 shots 新旧合计');
    ok(res.body.retentionDays === 7, '保留 7 天');

    const cleared = await postJson(handler.cache, { action: 'clear-scan' });
    ok(cleared.status === 200 && cleared.body.removed === 2, '默认清理只清当前新根 2 个');
    ok(!fs.existsSync(path.join(cacheDir, 'a.json')) && !fs.existsSync(path.join(cacheDir, 'b.json')), 'scan-cache json 已删');
    ok(fs.existsSync(path.join(legacyCacheDir, 'c.json')), '默认不动旧根 scan-cache');
    ok(fs.existsSync(path.join(cacheDir, 'keep.txt')), '非 json 不动');
    ok(fs.existsSync(path.join(shotsDir, 'BV-board.jpg')), '分镜图不受影响');

    const clearedLegacy = await postJson(handler.cache, { action: 'clear-scan', legacy: true });
    ok(clearedLegacy.status === 200 && clearedLegacy.body.removed === 1, 'legacy:true 才清旧根');

    const bad = await postJson(handler.cache, { action: 'nuke' });
    ok(bad.status === 400 && bad.body.code === 'BILI_CACHE_ACTION', '未知缓存动作 400');
  }

  // 8) 方法不允许
  {
    const res = makeRes();
    await handler.videos({ method: 'PUT', headers: {} }, res, urlOf());
    ok(res.status === 405, 'PUT /bili/videos 405');
    const del = makeRes();
    await handler.videosDelete({ method: 'GET', headers: {} }, del);
    ok(del.status === 405, 'GET /bili/videos/delete 405');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-bili-videos-route：${pass} 项通过`);
