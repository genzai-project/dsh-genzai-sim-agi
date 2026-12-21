/**
 * @file lib/routes/bili-media.js
 * @role P49-R6：B站 页的媒体/本地视频路由（`/bili/media`、`/bili/videos`、`/bili/videos/delete`、
 *       `/bili/videos/restore`、`/bili/cache`）。
 * @exports createBiliMediaHandlers
 * @note 鉴权由 register 的 `route()` 统一把关（本机回环 + 同源 + DSH connection）。
 *       上传是**原始字节**（`application/octet-stream` + `x-filename`），register 里单独放行这一条；
 *       其余写操作仍必须是 `application/json`。所有文件操作都在 bili-media-service 里做根守门。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  MEDIA_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  resolveMediaPath,
  parseUploadName,
  receiveUpload,
  commitUpload,
  listVideos,
  moveToTrash,
  restoreFromTrash,
  scanCacheStats,
  clearScanCache,
  videosTrashStats,
  shotsCacheStats,
  mediaRoots,
} from '../bili-media-service.js';
import { ffmpegPath } from '../../tools/lib/ffmpeg.mjs';
import { probeVideo } from '../../tools/lib/video-scan.mjs';

export function createBiliMediaHandlers({ json, readBody, pluginLog = () => {}, dataRoot } = {}) {
  if (typeof json !== 'function') throw new Error('createBiliMediaHandlers: 缺少 json');
  if (typeof readBody !== 'function') throw new Error('createBiliMediaHandlers: 缺少 readBody');

  const fail = (res, status, code, error, hint = '') => {
    json(res, status, { ok: false, code, error, ...(hint ? { hint } : {}) });
  };

  async function readJson(req) {
    const raw = await readBody(req);
    if (raw && typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw || '{}')); } catch { return null; }
  }

  /** GET/HEAD /bili/media?path=<相对数据根或绝对路径>：只读白名单根里的 jpg/png/txt/json。 */
  async function media(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fail(res, 405, 'BILI_MEDIA_METHOD', '媒体服务只支持 GET/HEAD');
      return;
    }
    const resolved = resolveMediaPath(dataRoot, url?.searchParams?.get('path'));
    if (!resolved.ok) {
      if (resolved.code === 'BILI_MEDIA_OUTSIDE' || resolved.code === 'BILI_MEDIA_LINK_OUTSIDE') {
        pluginLog(`[bili-media] 拒绝越界读取：${String(url?.searchParams?.get('path') ?? '').slice(0, 200)}`);
      }
      fail(res, resolved.status || 400, resolved.code, resolved.error, resolved.hint || '');
      return;
    }
    let stream;
    try {
      res.writeHead(200, {
        'Content-Type': resolved.mime,
        'Content-Length': String(resolved.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      stream = fs.createReadStream(resolved.file);
    } catch (error) {
      pluginLog(`[bili-media] 响应失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
      return;
    }
    stream.on('error', (error) => {
      pluginLog(`[bili-media] 读文件失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
    });
    stream.pipe(res);
  }

  /** GET /bili/videos：本地视频列表；POST：原始 body 上传（≤500MB，白名单扩展，重名加序号）。 */
  async function videos(req, res, url) {
    if (req.method === 'GET') {
      const withDuration = url?.searchParams?.get('duration') === '1';
      const limit = Math.max(1, Math.min(200, Number(url?.searchParams?.get('limit')) || 200));
      const ffmpeg = withDuration ? ffmpegPath() : '';
      const probe = ffmpeg ? (file) => probeVideo(ffmpeg, file, { timeoutMs: 6000 }) : null;
      const result = listVideos({ dataRoot, probe, limit });
      if (!result.ok) { fail(res, 500, result.code, result.error, '检查 data/videos 目录权限'); return; }
      json(res, 200, {
        ok: true,
        root: result.root,
        items: result.items,
        trash: result.trash,
        truncated: result.truncated === true,
        missing: result.missing === true,
        limits: { uploadBytes: UPLOAD_MAX_BYTES, extensions: ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv'] },
      });
      return;
    }
    if (req.method !== 'POST') {
      fail(res, 405, 'BILI_VIDEOS_METHOD', '本地视频只支持 GET/POST');
      return;
    }
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) {
      fail(res, 413, 'BILI_UPLOAD_TOO_LARGE', `文件超过 ${UPLOAD_MAX_BYTES / 1024 / 1024}MB 上限`, '先压缩或切成小段再传');
      return;
    }
    // 头里的中文必须由前端 encodeURIComponent；这里兼容已解码的原始头。
    const rawHeader = String(req.headers?.['x-filename'] ?? url?.searchParams?.get('name') ?? '').trim();
    let name = rawHeader;
    if (name && /%[0-9a-f]{2}/i.test(name)) {
      try { name = decodeURIComponent(name); } catch { /* 保留原始串，下面会按非法字符拒绝 */ }
    }
    const parsed = parseUploadName(name);
    if (!parsed.ok) { fail(res, 400, parsed.code, parsed.error, parsed.hint || '支持 mp4/mkv/webm/mov/avi/flv'); return; }
    const roots = mediaRoots(dataRoot);
    if (!dataRoot || !roots.ok) { fail(res, 500, 'BILI_VIDEOS_ROOT', '没有解析到数据根'); return; }
    // P53-R4：上传写新根 `data/video/videos`（legacy 模式才写旧根）。
    const dir = roots.videosWrite;
    const received = await receiveUpload(req, { dir, limit: UPLOAD_MAX_BYTES });
    if (!received.ok) { fail(res, received.status || 400, received.code, received.error, received.hint || ''); return; }
    const committed = commitUpload(received.temp, { dir, name: parsed.name });
    if (!committed.ok) { fail(res, committed.status || 500, committed.code, committed.error, committed.hint || ''); return; }
    pluginLog(`[bili-videos] 上传 ${committed.name}（${committed.bytes} 字节）`);
    json(res, 200, {
      ok: true,
      item: { name: committed.name, size: committed.bytes, ext: path.extname(committed.name).toLowerCase() },
      renamed: committed.name !== parsed.name,
    });
  }

  /** POST /bili/videos/delete {name}：移到 data/videos/.trash/<日期>/，返回可撤回路径。 */
  async function videosDelete(req, res) {
    if (req.method !== 'POST') { fail(res, 405, 'BILI_VIDEOS_METHOD', '只支持 POST'); return; }
    const body = await readJson(req);
    if (!body) { fail(res, 400, 'BILI_VIDEOS_BODY', '请求体不是合法 JSON'); return; }
    const result = moveToTrash({ dataRoot, name: body.name });
    if (!result.ok) { fail(res, result.status || 400, result.code, result.error, result.hint || ''); return; }
    json(res, 200, {
      ok: true,
      name: result.name,
      trashPath: result.trashPath,
      trashRel: result.trashRel,
      bytes: result.bytes,
      hint: '已移到回收站（data/videos/.trash），7 天后随 cache 清；点「撤回」可以移回来。',
      undo: { path: `/bili/videos/restore`, body: { path: result.trashPath } },
    });
  }

  /** POST /bili/videos/restore {path}：撤回（回收站 → data/videos）。 */
  async function videosRestore(req, res) {
    if (req.method !== 'POST') { fail(res, 405, 'BILI_VIDEOS_METHOD', '只支持 POST'); return; }
    const body = await readJson(req);
    if (!body) { fail(res, 400, 'BILI_VIDEOS_BODY', '请求体不是合法 JSON'); return; }
    const result = restoreFromTrash({ dataRoot, trashPath: body.path });
    if (!result.ok) { fail(res, result.status || 400, result.code, result.error, result.hint || ''); return; }
    json(res, 200, { ok: true, name: result.name, hint: `已撤回 ${result.name}` });
  }

  /** GET /bili/cache：扫描缓存/分镜缓存/回收站占用（新旧根合计）；POST {action:'clear-scan', legacy?}。 */
  async function cache(req, res) {
    if (req.method === 'GET') {
      const shots = shotsCacheStats({ dataRoot });
      const scan = scanCacheStats({ dataRoot });
      const trash = videosTrashStats({ dataRoot, legacy: true });
      json(res, 200, {
        ok: true,
        scanCache: { files: scan.files, bytes: scan.bytes, oldest: scan.oldest, dirs: scan.dirs },
        shots: { files: shots.files, bytes: shots.bytes, roots: shots.roots },
        trash: { files: trash.files, bytes: trash.bytes },
        retentionDays: 7,
        mediaMaxBytes: MEDIA_MAX_BYTES,
      });
      return;
    }
    if (req.method !== 'POST') { fail(res, 405, 'BILI_CACHE_METHOD', '只支持 GET/POST'); return; }
    const body = await readJson(req);
    if (!body) { fail(res, 400, 'BILI_CACHE_BODY', '请求体不是合法 JSON'); return; }
    if (body.action !== 'clear-scan') {
      fail(res, 400, 'BILI_CACHE_ACTION', 'action 只支持 clear-scan', '清缓存只清 scan-cache，不动分镜图/字幕');
      return;
    }
    const result = clearScanCache({ dataRoot, legacy: body.legacy === true });
    if (!result.ok) { fail(res, result.status || 500, result.code, result.error, result.hint || ''); return; }
    pluginLog(`[bili-cache] 清理扫描缓存 ${result.removed} 个文件（${result.bytes} 字节）`);
    json(res, 200, { ok: true, removed: result.removed, bytes: result.bytes, hint: `已清理 ${result.removed} 个扫描缓存文件` });
  }

  return { media, videos, videosDelete, videosRestore, cache };
}
