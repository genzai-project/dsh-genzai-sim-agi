/**
 * @file video/store.mjs
 * @role 视频产物的路径封装：新根 `<数据根>/video/{shots,videos}` 优先、旧根 `<数据根>/{shots,videos}` 回退；
 *       角色历史新 `<角色>/video/watch-history*.jsonl` 优先、旧 `<角色>/bili/...` 回退。
 * @exports videoRootMode, videoPaths, videoShotsRoot, videoSubsRoot, videoAsrRoot, videoAsrSubsRoot,
 *          videoTmpRoot, videoMusicRoot, videoMusicTagsRoot, videoAcoustidCacheFile, videoMusicNotesFile,
 *          videoUsageFile, musicRoot, musicTagsRoot, musicNotesFile, musicAcoustidCacheFile, musicUsageFile,
 *          musicRootMode, ensureMusicDir,
 *          musicTtsRoot, ensureMusicTtsDir,
 *          videoShotsPath, ensureDir, ensureVideoAsrDir, ensureVideoMusicDir, ensureVideoTmpDir,
 *          writeTextFile, writeJsonFile, fileBytes, safeFileId, shotsStatsLine, pruneShotsStats
 * @note R4 的**唯一路径入口**：读写都先问这里；`bili.config.json` 的 `shots.dir` 仍由 shots-cache 最优先。
 *       `GENZAI_VIDEO_LEGACY=1` 时全走旧根（读写一致，避免分裂）；否则任一新根目录存在 → 新根。
 *       不因“读”创建目录。
 *       P54-R8：音乐默认根改为 `<数据根>/music`（读 unified 的 music.*；preferLegacy → data/video/music）；
 *       旧 `videoMusic*` 函数保留给旧调用/回退，不删旧根。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MUSIC, readMusicConfigFromDisk, musicRootFor, musicRootInfo } from '../../../lib/music-config.js';
import {
  shotsRoot, previousShotsRoot, legacyShotsRoot, fallbackShotsRoot, pruneShots,
} from '../shots-cache.mjs';
import { videosRoot, previousVideosRoot } from '../local-video.mjs';
import { dataPaths, resolveDataHome } from '../../../../../src/data-home.js';
import {
  watchHistoryFile, newWatchHistoryFile, legacyWatchHistoryFile,
} from '../watch-history.mjs';

function existsDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * 新根模式：`GENZAI_VIDEO_LEGACY=1` → legacy；否则 `<home>/video/shots` 或 `<home>/video/videos`
 * 任一存在 → new；否则 legacy。纯判断，不建目录。
 * @param {{env?:object, home?:string}} [opts]
 */
export function videoRootMode({ env = process.env, home = '' } = {}) {
  if (String(env?.GENZAI_VIDEO_LEGACY ?? '').trim() === '1') return 'legacy';
  const base = String(home || dataPaths(resolveDataHome()).home);
  if (existsDir(path.join(base, 'video', 'shots')) || existsDir(path.join(base, 'video', 'videos'))) return 'new';
  return 'legacy';
}

/**
 * 当前视频相关路径快照（每次调用重算，测试/搬家用 GENZAI_DATA_HOME / SURFCORE_BILI_CONFIG 也生效）。
 * @returns {{home:string, mode:'legacy'|'new', root:string, video:string, shots:string, videos:string,
 *            legacyShots:string, legacyVideos:string, activeShots:string, activeVideos:string,
 *            homeShots:string, subs:string, asr:string, asrSubs:string, tmp:string, usage:string,
 *            scanCache:string, fallback:string, watchHistory:string, watchHistoryRotated:string,
 *            legacyWatchHistory:string, newWatchHistory:string}}
 */
export function videoPaths() {
  const resolution = resolveDataHome();
  const home = dataPaths(resolution).home;
  const root = path.join(home, 'video');
  const shots = path.join(root, 'shots');
  const videos = path.join(root, 'videos');
  const activeShots = shotsRoot();
  const activeVideos = videosRoot();
  const history = watchHistoryFile();
  return {
    home,
    mode: videoRootMode({ home }),
    root,
    // `video`/`shots`/`videos` 指新根；active* 是当前实际读写根。
    video: root,
    shots,
    videos,
    legacyShots: previousShotsRoot(),
    legacyVideos: previousVideosRoot(),
    // 更老的 `~/.dsh/shots`（只给 cache --legacy）。
    ancientShots: legacyShotsRoot(),
    activeShots,
    activeVideos,
    homeShots: activeShots,
    subs: path.join(activeShots, 'subs'),
    // R7：ASR 产物走新根固定子目录（即使 shots 还在旧根）：
    //   asr = 台词缓存；asrSubs = ASR 生成的 LINES JSON；tmp = 抽音频/切窗临时文件。
    asr: path.join(root, 'asr'),
    asrSubs: path.join(root, 'subs'),
    tmp: path.join(root, 'tmp'),
    // R8：云端按秒记账（只记云端；本地不收费）。
    usage: path.join(root, 'usage.json'),
    // R9：音乐标签缓存（`music/tags/<sha1>.json`）与 AcoustID 查询缓存（jsonl，30 天）。
    music: path.join(root, 'music'),
    musicTags: path.join(root, 'music', 'tags'),
    musicAcoustid: path.join(root, 'music', 'acoustid.jsonl'),
    // R10：AI 歌“听懂了什么”的笔记（sourceId + 材料 hash 去重，不写材料原文）。
    musicNotes: path.join(root, 'music', 'notes.jsonl'),
    scanCache: path.join(activeShots, 'scan-cache'),
    fallback: fallbackShotsRoot(),
    watchHistory: history,
    watchHistoryRotated: history.replace(/\.jsonl$/, '.1.jsonl'),
    legacyWatchHistory: legacyWatchHistoryFile(),
    newWatchHistory: newWatchHistoryFile(),
  };
}

/** 分镜/九宫格产物目录（新根存在用新根，否则旧根）。 */
export function videoShotsRoot() {
  return videoPaths().activeShots;
}

/** 字幕清单/台词 JSON 目录（字幕产物，跟着当前 shots 根走）。 */
export function videoSubsRoot() {
  return videoPaths().subs;
}

/** R7 ASR 台词缓存目录（`<数据根>/video/asr`，固定新根）。 */
export function videoAsrRoot() {
  return videoPaths().asr;
}

/** R7 ASR 生成的 LINES JSON 目录（`<数据根>/video/subs`，固定新根）。 */
export function videoAsrSubsRoot() {
  return videoPaths().asrSubs;
}

/** R7 抽音频/切窗临时目录（`<数据根>/video/tmp`，用完清）。 */
export function videoTmpRoot() {
  return videoPaths().tmp;
}

/** R9 音乐缓存根（`<数据根>/video/music`，固定新根）。 */
export function videoMusicRoot() {
  return videoPaths().music;
}

/** R9 音乐标签缓存目录（`<数据根>/video/music/tags`）。 */
export function videoMusicTagsRoot() {
  return videoPaths().musicTags;
}

/** R9 AcoustID 查询缓存（`<数据根>/video/music/acoustid.jsonl`）。 */
export function videoAcoustidCacheFile() {
  return videoPaths().musicAcoustid;
}

/** R10 音乐笔记（`<数据根>/video/music/notes.jsonl`）。 */
export function videoMusicNotesFile() {
  return videoPaths().musicNotes;
}

/** R8 云端按秒记账文件（`<数据根>/video/usage.json`）。 */
export function videoUsageFile() {
  return videoPaths().usage;
}

// ── P54-R8：音乐新根（默认 `<数据根>/music`；preferLegacy 回退 `data/video/music`）──
/** 当前音乐配置；读不到 config.json 时按默认值（不抛）。 */
function musicConfigNow() {
  try { return readMusicConfigFromDisk().config; } catch { return DEFAULT_MUSIC; }
}

/**
 * 音乐根模式：`legacy`（preferLegacy）/ `default`（<home>/music）/ `custom`（music.dataRoot）。
 * 纯判断，不建目录。
 */
export function musicRootMode({ env = process.env, home = '' } = {}) {
  const base = String(home || dataPaths(resolveDataHome({ env })).home);
  try {
    return musicRootInfo(readMusicConfigFromDisk({ env }).config, { home: base }).mode;
  } catch {
    return 'default';
  }
}

/** 音乐根（每次调用重算；测试/搬家用 GENZAI_DATA_HOME 也生效）。 */
export function musicRoot() {
  return musicRootFor(musicConfigNow(), { home: dataPaths(resolveDataHome()).home });
}

/** 音乐标签缓存目录（`<音乐根>/tags`）。 */
export function musicTagsRoot() {
  return path.join(musicRoot(), 'tags');
}

/** 音乐笔记（`<音乐根>/notes.jsonl`；沿用现有字段）。 */
export function musicNotesFile() {
  return path.join(musicRoot(), 'notes.jsonl');
}

/** AcoustID 查询缓存（`<音乐根>/acoustid-cache.json`；旧 `.jsonl` 仍可读）。 */
export function musicAcoustidCacheFile() {
  return path.join(musicRoot(), 'acoustid-cache.json');
}

/** 音乐用量（`<音乐根>/usage.json`；标签/识曲/深度听懂计数）。 */
export function musicUsageFile() {
  return path.join(musicRoot(), 'usage.json');
}

/** P54-R11：TTS 缓存目录（`<音乐根>/tts`；内容寻址的 hash.wav）。 */
export function musicTtsRoot() {
  return path.join(musicRoot(), 'tts');
}

/** 建音乐标签目录（`<音乐根>/tags`）。 */
export function ensureMusicDir() {
  return ensureDir(musicTagsRoot());
}

/** 建 TTS 缓存目录（`<音乐根>/tts`）。 */
export function ensureMusicTtsDir() {
  return ensureDir(musicTtsRoot());
}

/** 建 ASR 缓存目录（`<数据根>/video/asr`）。 */
export function ensureVideoAsrDir() {
  return ensureDir(videoAsrRoot());
}

/** 建音乐缓存目录（`<数据根>/video/music/tags`）。 */
export function ensureVideoMusicDir() {
  return ensureDir(videoMusicTagsRoot());
}

/** 建视频临时目录（`<数据根>/video/tmp`）。 */
export function ensureVideoTmpDir() {
  return ensureDir(videoTmpRoot());
}

/** `<当前 shots 根>/<...parts>`。 */
export function videoShotsPath(...parts) {
  return path.join(videoShotsRoot(), ...parts);
}

/** 建目录；失败不抛（调用方自己决定要不要报错）。 */
export function ensureDir(dir) {
  try {
    fs.mkdirSync(String(dir), { recursive: true });
    return { ok: true, dir: String(dir) };
  } catch (error) {
    return { ok: false, dir: String(dir), error: String(error?.message ?? error) };
  }
}

/**
 * 写文本文件（自动建父目录）。
 * @returns {{ok:true, file:string, bytes:number}|{ok:false, file:string, error:string}}
 */
export function writeTextFile(file, text) {
  const target = String(file ?? '');
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(text ?? ''), 'utf8');
    return { ok: true, file: target, bytes: Buffer.byteLength(String(text ?? ''), 'utf8') };
  } catch (error) {
    return { ok: false, file: target, error: String(error?.message ?? error) };
  }
}

/** JSON 落盘（尾部带换行，与旧产物一致）。 */
export function writeJsonFile(file, data) {
  return writeTextFile(file, `${JSON.stringify(data)}\n`);
}

/** 普通文件字节数；不存在/目录返回 0。 */
export function fileBytes(file) {
  try {
    const st = fs.statSync(String(file));
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * 产物文件名用的安全 id：B站 用 BV；本地用文件名（去扩展名、只留安全字符）。
 * @param {string} name
 * @param {{fallback?:string, max?:number}} [opts]
 */
export function safeFileId(name, { fallback = 'local', max = 80 } = {}) {
  const raw = String(name ?? '');
  const base = path.basename(raw).replace(/\.[^./\\]+$/, '');
  const safe = base
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._]+/, '')
    .slice(0, Math.max(1, Number(max) || 80));
  return safe || fallback;
}

/** 清理 shots 缓存并返回一行摘要（失败返回空串，不阻塞看片）。 */
export function pruneShotsStats(opts = {}) {
  try {
    return shotsStatsLine(pruneShots(opts));
  } catch {
    return '';
  }
}

/**
 * 直接把 pruneShots 的统计对象转成一行（测试用；避免为了看格式去跑清理）。
 * @param {object} stats
 */
export function shotsStatsLine(stats = {}) {
  const retention = Number(stats.retentionDays) > 0 ? `保留 ${stats.retentionDays} 天` : '不按天清理';
  const cap = Number(stats.maxMB) > 0 ? ` · 上限 ${stats.maxMB} MB` : '';
  const mb = (Number(stats.bytes || 0) / 1024 / 1024).toFixed(1);
  const cleaned = Number(stats.removed) > 0
    ? ` · 本次清理 ${stats.removed} 个 / ${(Number(stats.freed || 0) / 1024 / 1024).toFixed(1)} MB`
    : '';
  const failed = Array.isArray(stats.errors) && stats.errors.length ? ` · ${stats.errors.length} 个清理失败` : '';
  return `B站缓存：${Number(stats.files) || 0} 个文件 / ${mb} MB（${retention}${cap}${cleaned}${failed}）`;
}
