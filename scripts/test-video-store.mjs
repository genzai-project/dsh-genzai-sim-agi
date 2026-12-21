// P53-R4：视频路径入口（新根/旧根/GENZAI_VIDEO_LEGACY/不建空目录/历史新根优先）。
// 临时 GENZAI_DATA_HOME + SURFCORE_BILI_CONFIG；不碰真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-store-'));
process.env.GENZAI_DATA_HOME = TMP;
process.env.SURFCORE_BILI_CONFIG = path.join(TMP, 'bili.config.json');
fs.writeFileSync(process.env.SURFCORE_BILI_CONFIG, JSON.stringify({ shots: { dir: '' } }), 'utf8');

const charDir = path.join(TMP, 'characters', 'char-test');
fs.mkdirSync(path.join(charDir, 'bili'), { recursive: true });
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(TMP, 'characters', 'current.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(charDir, 'bili', 'watch-history.jsonl'), '{"title":"old"}\n');
fs.mkdirSync(path.join(TMP, 'shots', 'video'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'shots', 'video', 'old.jpg'), 'x');
fs.mkdirSync(path.join(TMP, 'videos'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'videos', 'old.mp4'), 'x');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const store = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/store.mjs');
const localVideo = await import('../plugins/dsh-genzai-sim-agi/tools/lib/local-video.mjs');

try {
  let p = store.videoPaths();
  ok(p.mode === 'legacy', '没有新根 = legacy 模式');
  ok(p.activeShots === path.join(TMP, 'shots'), 'activeShots 回旧根', p.activeShots);
  ok(p.activeVideos === path.join(TMP, 'videos'), 'activeVideos 回旧根', p.activeVideos);
  ok(p.shots === path.join(TMP, 'video', 'shots') && p.videos === path.join(TMP, 'video', 'videos'), '新根字段仍指新路径');
  ok(p.legacyShots === path.join(TMP, 'shots') && p.legacyVideos === path.join(TMP, 'videos'), '旧根字段可指认');
  ok(p.watchHistory === path.join(charDir, 'bili', 'watch-history.jsonl'), '未迁移历史读旧根');
  ok(!fs.existsSync(path.join(TMP, 'video')), '读 videoPaths 不创建 data/video');

  // 新 shots 出现 → shots 走新根，videos 仍旧根（各自独立）。
  fs.mkdirSync(path.join(TMP, 'video', 'shots', 'video'), { recursive: true });
  p = store.videoPaths();
  ok(p.mode === 'new', 'video/shots 存在 = new 模式');
  ok(p.activeShots === path.join(TMP, 'video', 'shots'), 'activeShots 走新根');
  ok(p.activeVideos === path.join(TMP, 'videos'), 'videos 新根不存在仍回旧根');
  ok(store.videoShotsRoot() === path.join(TMP, 'video', 'shots'), 'videoShotsRoot 走新根');
  ok(store.videoSubsRoot() === path.join(TMP, 'video', 'shots', 'subs'), 'videoSubsRoot 走新根');
  ok(store.videoAsrRoot() === path.join(TMP, 'video', 'asr') && p.asr === path.join(TMP, 'video', 'asr'), 'ASR 缓存目录固定新根');
  ok(store.videoAsrSubsRoot() === path.join(TMP, 'video', 'subs') && p.asrSubs === path.join(TMP, 'video', 'subs'), 'ASR 台词目录固定新根');
  ok(store.videoTmpRoot() === path.join(TMP, 'video', 'tmp') && p.tmp === path.join(TMP, 'video', 'tmp'), 'ASR 临时目录固定新根');
  ok(store.videoUsageFile() === path.join(TMP, 'video', 'usage.json') && p.usage === path.join(TMP, 'video', 'usage.json'), '云端记账文件固定新根');
  ok(!fs.existsSync(path.join(TMP, 'video', 'asr')), '读 videoPaths 不建 asr 目录');
  ok(store.ensureVideoAsrDir().ok === true && fs.existsSync(path.join(TMP, 'video', 'asr')), 'ensureVideoAsrDir 建目录');
  ok(store.videoShotsPath('video') === path.join(TMP, 'video', 'shots', 'video'), 'videoShotsPath 走新根');

  // 新 videos 出现 → videos 也走新根；列表合并旧根。
  fs.mkdirSync(path.join(TMP, 'video', 'videos'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'video', 'videos', 'new.mp4'), 'x');
  p = store.videoPaths();
  ok(p.activeVideos === path.join(TMP, 'video', 'videos'), 'activeVideos 走新根');
  ok(localVideo.videosRoot() === path.join(TMP, 'video', 'videos'), 'local-video videosRoot 走新根');
  ok(localVideo.videosRoots().length === 2, 'videosRoots 同时认新旧');
  const list = localVideo.listLocalVideos();
  ok(list.items.some((item) => item.name === 'new.mp4') && list.items.some((item) => item.name === 'old.mp4'), '本地视频列新旧合并');

  // 角色 video/ 出现 → 默认历史写新根。
  fs.mkdirSync(path.join(charDir, 'video'), { recursive: true });
  p = store.videoPaths();
  ok(p.watchHistory === path.join(charDir, 'video', 'watch-history.jsonl'), '迁移后默认历史走新根');
  ok(p.legacyWatchHistory === path.join(charDir, 'bili', 'watch-history.jsonl'), '旧历史仍可指认');

  // GENZAI_VIDEO_LEGACY=1 → 读写都旧根，避免分裂。
  process.env.GENZAI_VIDEO_LEGACY = '1';
  p = store.videoPaths();
  ok(p.mode === 'legacy', 'legacy=1 模式');
  ok(p.activeShots === path.join(TMP, 'shots') && p.activeVideos === path.join(TMP, 'videos'), 'legacy=1 读写旧根');
  ok(p.watchHistory === path.join(charDir, 'bili', 'watch-history.jsonl'), 'legacy=1 历史旧根');
  delete process.env.GENZAI_VIDEO_LEGACY;
  ok(store.videoPaths().mode === 'new', '去掉 legacy 开关恢复新根');

  // 纯函数：videoRootMode 只看目录/开关，不建目录。
  fs.rmSync(path.join(TMP, 'video'), { recursive: true, force: true });
  ok(store.videoRootMode({ env: {}, home: TMP }) === 'legacy', 'videoRootMode 无新根 = legacy');
  ok(store.videoRootMode({ env: { GENZAI_VIDEO_LEGACY: '1' }, home: TMP }) === 'legacy', 'videoRootMode legacy 开关');
  ok(!fs.existsSync(path.join(TMP, 'video')), 'videoRootMode 不建目录');
} finally {
  delete process.env.GENZAI_VIDEO_LEGACY;
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-store: ${passed} 项断言通过`);
