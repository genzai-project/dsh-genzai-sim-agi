// P47-R5：本地视频（`<数据根>/videos/`）的路径安全边界、列表与 sidecar。
// 不联网、不依赖 ffmpeg（探针可注入）；符号链接建不了就跳过那一条。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-local-video-'));
process.env.GENZAI_DATA_HOME = TMP;
const VIDEOS = path.join(TMP, 'videos');
fs.mkdirSync(VIDEOS, { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
function write(file, bytes = 1024) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x41));
  return file;
}

const {
  VIDEO_EXTENSIONS, MAX_VIDEO_BYTES, MAX_VIDEO_DURATION, videosRoot, videosRoots,
  newVideosRoot, previousVideosRoot, isInsideVideosRoot,
  resolveLocalVideo, listLocalVideos, findSidecar, localInfo, videosTrashRoot,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/local-video.mjs');

try {
  ok(VIDEO_EXTENSIONS.includes('.mp4') && VIDEO_EXTENSIONS.includes('.mkv') && !VIDEO_EXTENSIONS.includes('.exe'), '扩展名白名单');
  ok(MAX_VIDEO_BYTES === 2 * 1024 * 1024 * 1024 && MAX_VIDEO_DURATION === 7200, '2GB / 2 小时上限');
  ok(videosRoot() === VIDEOS, 'videosRoot 跟随 GENZAI_DATA_HOME', videosRoot());
  ok(isInsideVideosRoot(path.join(VIDEOS, 'a.mp4')) && !isInsideVideosRoot(path.join(TMP, 'a.mp4')), '目录内判定');
  ok(!isInsideVideosRoot(path.join(TMP, 'videosx', 'a.mp4')), '同前缀兄弟目录不算');

  // ── 目录内 / 子目录 ──
  const clip = write(path.join(VIDEOS, 'clip.mp4'), 2048);
  const nested = write(path.join(VIDEOS, 'series', 'ep1.webm'), 512);
  const okClip = resolveLocalVideo('clip.mp4');
  ok(okClip.ok && okClip.file === clip && okClip.size === 2048 && okClip.ext === '.mp4', '目录内文件通过', JSON.stringify(okClip));
  const okNested = resolveLocalVideo('series/ep1.webm');
  ok(okNested.ok && okNested.file === nested, '子目录相对名可用（仍不递归列）');
  ok(resolveLocalVideo('series\\ep1.webm').ok, 'Windows 反斜杠也收');

  // ── 拒绝：绝对/穿越/控制字符/扩展名/目录 ──
  ok(resolveLocalVideo(clip).code === 'LOCAL_VIDEO_ABSOLUTE', '绝对路径拒绝');
  ok(resolveLocalVideo('C:\\Windows\\win.ini.mp4').code === 'LOCAL_VIDEO_ABSOLUTE', '盘符路径拒绝');
  ok(resolveLocalVideo('..\\outside.mp4').code === 'LOCAL_VIDEO_TRAVERSAL', '.. 穿越拒绝');
  ok(resolveLocalVideo('series/../../outside.mp4').code === 'LOCAL_VIDEO_TRAVERSAL', '中间 .. 也拒绝');
  ok(resolveLocalVideo('bad\u0001name.mp4').code === 'LOCAL_VIDEO_NAME', '控制字符拒绝');
  ok(resolveLocalVideo('').code === 'LOCAL_VIDEO_EMPTY', '空名拒绝');
  ok(resolveLocalVideo('note.txt').code === 'LOCAL_VIDEO_EXT', '非白名单扩展名拒绝');
  ok(resolveLocalVideo('missing.mp4').code === 'LOCAL_VIDEO_NOT_FOUND', '不存在给原因');
  fs.mkdirSync(path.join(VIDEOS, 'folder.mp4'));
  ok(resolveLocalVideo('folder.mp4').code === 'LOCAL_VIDEO_NOT_FILE', '目录不读');

  // ── 体积 / 时长（注入 probe） ──
  ok(resolveLocalVideo('clip.mp4', { maxBytes: 10 }).code === 'LOCAL_VIDEO_TOO_LARGE', '超过 2GB 上限（测试用 10B 模拟）');
  const longProbe = () => ({ ok: true, duration: 7201, width: 1280, height: 720, hasAudio: true });
  ok(resolveLocalVideo('clip.mp4', { probe: longProbe }).code === 'LOCAL_VIDEO_TOO_LONG', '超过 2 小时拒绝');
  const goodProbe = () => ({ ok: true, duration: 30, width: 1280, height: 720, hasAudio: true });
  const probed = resolveLocalVideo('clip.mp4', { probe: goodProbe });
  ok(probed.ok && probed.duration === 30 && probed.width === 1280 && probed.hasAudio === true, '探针结果带时长/分辨率/音轨');
  ok(resolveLocalVideo('clip.mp4', { probe: () => ({ ok: false, error: '坏文件' }) }).code === 'LOCAL_PROBE_FAILED', '探针失败给原因');

  // ── 列表：不递归、过滤扩展名、不跟链接 ──
  write(path.join(VIDEOS, 'note.txt'), 10);
  if (process.platform === 'win32') write(path.join(VIDEOS, 'big-name.MP4'), 16);
  let linked = '';
  try {
    const target = path.join(TMP, 'outside.mp4');
    write(target, 32);
    linked = path.join(VIDEOS, 'link.mp4');
    fs.symlinkSync(target, linked, 'file');
  } catch { linked = ''; }
  const listed = listLocalVideos({ probe: (file) => ({ ok: true, duration: path.basename(file) === 'clip.mp4' ? 30 : 5, width: 1, height: 1, hasAudio: false }) });
  ok(listed.ok && listed.root === VIDEOS, '列表根正确');
  const names = listed.items.map((x) => x.name);
  ok(names.includes('clip.mp4') && names.includes('big-name.MP4'), '大小写扩展名都列');
  ok(!names.includes('note.txt') && !names.includes('folder.mp4'), '过滤非视频/目录');
  ok(!names.includes('ep1.webm'), '不递归子目录');
  ok(!linked || !names.includes('link.mp4'), '不跟符号链接');
  const mp4Item = listed.items.find((x) => x.name === 'clip.mp4');
  ok(mp4Item && mp4Item.size === 2048 && mp4Item.duration === 30, '列表带大小/时长');
  ok(listLocalVideos({ root: path.join(TMP, 'no-such-dir') }).missing === true, '目录不存在 → 空列表 + missing');

  // ── sidecar 优先级 ──
  const sideVideo = path.join(VIDEOS, 'withsub.mp4');
  write(sideVideo, 128);
  ok(findSidecar(sideVideo).ok === false, '没有 sidecar');
  write(path.join(VIDEOS, 'withsub.vtt'));
  ok(findSidecar(sideVideo).ext === 'vtt', '只有 vtt 时选 vtt');
  write(path.join(VIDEOS, 'withsub.ass'));
  ok(findSidecar(sideVideo).ext === 'ass', '没有 srt 时选 ass');
  write(path.join(VIDEOS, 'withsub.srt'));
  const side = findSidecar(sideVideo);
  ok(side.ok && side.ext === 'srt' && side.path === path.join(VIDEOS, 'withsub.srt'), 'srt 优先');
  ok(findSidecar(path.join(VIDEOS, 'clip.mp4')).ok === false, '别的名字的 sidecar 不算');

  // ── localInfo ──
  const info = localInfo(clip, { probe: goodProbe });
  ok(info.ok && info.title === 'clip' && info.owner === '本地' && info.duration === 30, 'localInfo 标题/owner/时长', JSON.stringify(info));
  ok(localInfo(path.join(TMP, 'none.mp4')).ok === false, 'localInfo 不存在的文件失败');

  // ── P53-R4：新根优先 / 旧根回退 / 同时认两棵树 ──
  const NEW_VIDEOS = path.join(TMP, 'video', 'videos');
  fs.mkdirSync(NEW_VIDEOS, { recursive: true });
  write(path.join(NEW_VIDEOS, 'new-only.mp4'), 256);
  ok(videosRoot() === NEW_VIDEOS, '新根存在时 videosRoot 走新根', videosRoot());
  ok(newVideosRoot() === NEW_VIDEOS && previousVideosRoot() === VIDEOS, '新/旧根都能指认');
  ok(videosRoots().includes(NEW_VIDEOS) && videosRoots().includes(VIDEOS), 'videosRoots 同时含新旧');
  ok(isInsideVideosRoot(path.join(NEW_VIDEOS, 'x.mp4')) && isInsideVideosRoot(path.join(VIDEOS, 'x.mp4')), 'isInside 同时认新旧两棵树');
  const newOnly = resolveLocalVideo('new-only.mp4', { probe: goodProbe });
  ok(newOnly.ok && newOnly.file === path.join(NEW_VIDEOS, 'new-only.mp4'), '新根文件可解析');
  const legacyClip = resolveLocalVideo('clip.mp4', { probe: goodProbe });
  ok(legacyClip.ok && legacyClip.legacyRoot === true && legacyClip.file === path.join(VIDEOS, 'clip.mp4'), '新根找不到回退旧根');
  const merged = listLocalVideos({ probe: () => ({ ok: true, duration: 5, width: 1, height: 1, hasAudio: false }) });
  const mergedNames = merged.items.map((item) => item.name);
  ok(merged.root === NEW_VIDEOS && mergedNames.includes('new-only.mp4') && mergedNames.includes('clip.mp4'), '列表合并新旧根（新根优先）');
  ok(videosTrashRoot() === path.join(NEW_VIDEOS, '.trash'), '回收站写新根');
  process.env.GENZAI_VIDEO_LEGACY = '1';
  ok(videosRoot() === VIDEOS, 'GENZAI_VIDEO_LEGACY=1 强制旧根');
  ok(resolveLocalVideo('new-only.mp4').ok === false, 'legacy 模式不读新根');
  delete process.env.GENZAI_VIDEO_LEGACY;
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-bili-local-video: ${passed} 项断言通过`);
