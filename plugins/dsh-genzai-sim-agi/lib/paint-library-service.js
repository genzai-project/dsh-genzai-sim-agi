/**
 * @file lib/paint-library-service.js
 * @role 作品库/参考图/回收站/缩略图/媒体解析的宿主侧编排（P43-R6）
 * @exports createPaintLibraryService
 * @note 运行态写 `<数据根>/paint/`（library.json / library-meta.json / trash.json / thumbs/）；
 *       不写成片/参考图目录（回收站除外）。扫描跳过 `_trash`/隐藏目录/符号链接。
 */
import fs from 'node:fs';
import path from 'node:path';
import { paintConfigFrom } from './paint.js';
import {
  listPaintReferences, paintInboxConfig, isPathInsidePaintRoot,
  removePaintReferenceEntry, restorePaintReferenceEntry,
} from '../../../src/paint-inbox.js';
import {
  paintStatePaths, readJsonSafe, writeJsonAtomic, migratePaintRuntime,
} from '../../../src/paint-store.js';
import {
  scanPaintLibrary, queryPaintLibrary, queryPaintReferences, summarizePaintLibrary,
  findPaintLibraryItem, paintMimeOfFile, paintMediaId, scanPaintReferenceOrphans,
} from '../../../src/paint-library.js';
import { movePaintFileToTrash, restorePaintFile } from '../../../src/paint-trash.js';
import { makePaintThumb, paintThumbExt } from '../../../src/paint-media-tools.js';
import { ffmpegPath } from '../tools/lib/ffmpeg.mjs';

const CACHE_MS = 2000;
const MAX_TRASH = 500;
const MAX_REFERENCES = 1000;

function text(value, max = 200) {
  return String(value ?? '').slice(0, max);
}

export function createPaintLibraryService({
  stateDir = '', getConfig = () => ({}), pluginLog = () => {},
  now = Date.now, ffmpeg = null, run = null,
} = {}) {
  if (!stateDir) throw new Error('createPaintLibraryService: 缺少 stateDir');
  if (typeof getConfig !== 'function') throw new Error('createPaintLibraryService: 缺少 getConfig');
  const paths = paintStatePaths(stateDir);
  let cache = { at: 0, value: null };
  let migrationChecked = false;

  function config() {
    try { return paintConfigFrom(getConfig() || {}); } catch { return paintConfigFrom({}); }
  }

  function ensureMigration() {
    if (migrationChecked) return;
    migrationChecked = true;
    try {
      const result = migratePaintRuntime({ stateDir, now: now() });
      if (result.ok && !result.skipped && (result.jobs || result.usage)) {
        pluginLog(`[paint] 旧 jobs/usage 已只读迁到 paint/（jobs=${result.jobs} usage=${result.usage}）`);
      }
    } catch {}
  }

  function readFavorites() {
    const meta = readJsonSafe(paths.meta, null);
    const favorites = meta?.favorites && typeof meta.favorites === 'object' && !Array.isArray(meta.favorites)
      ? meta.favorites
      : {};
    return { version: 1, favorites, tags: meta?.tags && typeof meta.tags === 'object' ? meta.tags : {} };
  }

  function writeFavorites(meta) {
    writeJsonAtomic(paths.meta, {
      version: 1, favorites: meta.favorites || {}, tags: meta.tags || {}, updatedAt: new Date(now()).toISOString(),
    });
  }

  function readTrash() {
    const raw = readJsonSafe(paths.trash, null);
    return {
      version: 1,
      items: (Array.isArray(raw?.items) ? raw.items : []).filter((item) => item && item.id && item.trashPath && item.originalPath).slice(-MAX_TRASH),
    };
  }

  function writeTrash(trash) {
    writeJsonAtomic(paths.trash, { version: 1, items: trash.items.slice(-MAX_TRASH), updatedAt: new Date(now()).toISOString() });
  }

  function readIndex() {
    const raw = readJsonSafe(paths.library, null);
    if (!raw || !Array.isArray(raw.items)) return null;
    return raw;
  }

  function refresh({ force = false } = {}) {
    ensureMigration();
    const at = now();
    if (!force && cache.value && at - cache.at < CACHE_MS) return cache.value;
    const existing = readIndex();
    const scanned = scanPaintLibrary({ config: getConfig() || {}, previous: existing?.items || [], now: at });
    const previousItems = Array.isArray(existing?.items) ? existing.items : [];
    const changed = force || !existing
      || previousItems.length !== scanned.items.length
      || scanned.stats.reused !== scanned.items.length;
    if (changed) {
      try {
        writeJsonAtomic(paths.library, {
          version: 1,
          updatedAt: new Date(at).toISOString(),
          items: scanned.items,
          stats: scanned.stats,
        });
      } catch (error) {
        pluginLog(`[paint] 作品库索引写不了：${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    const value = { items: scanned.items, stats: scanned.stats, updatedAt: scanned.updatedAt };
    cache = { at, value };
    return value;
  }

  function items() {
    return refresh().items;
  }

  function query(params = {}) {
    const current = refresh();
    const favorites = readFavorites().favorites;
    return queryPaintLibrary({
      ...params,
      items: current.items,
      favorites,
      pageSize: params.pageSize || config().libraryPageSize,
    });
  }

  function storage() {
    const lib = refresh().items;
    const totals = summarizePaintLibrary(lib, { warnBytes: config().storageWarnBytes });
    let refBytes = 0;
    let refCount = 0;
    try {
      for (const item of referenceItems()) {
        refBytes += Number(item.bytes) || 0;
        refCount += 1;
      }
    } catch {}
    return {
      ...totals,
      bytes: totals.bytes + refBytes,
      count: totals.count + refCount,
      references: { count: refCount, bytes: refBytes },
      warn: totals.warnBytes > 0 && totals.bytes + refBytes > totals.warnBytes,
    };
  }

  function favorite(id, value) {
    const wanted = text(id, 80);
    const item = findPaintLibraryItem(refresh().items, wanted);
    if (!item) return { ok: false, code: 'PAINT_LIBRARY_NOT_FOUND', error: '作品库里没有这一条', hint: '刷新作品库再看' };
    const meta = readFavorites();
    if (value === false) delete meta.favorites[wanted];
    else meta.favorites[wanted] = { at: new Date(now()).toISOString(), name: item.name };
    writeFavorites(meta);
    return { ok: true, id: wanted, favorite: value !== false };
  }

  // ── 回收站 ───────────────────────────────────────────────────────────────

  function trashEntryOf({ category, to, mediaType, name, bytes, originalPath, indexEntry = null }) {
    return {
      id: `trash_${path.basename(to, path.extname(to))}_${now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      category,
      trashPath: to,
      originalPath,
      name: name || path.basename(to),
      mediaType: text(mediaType, 10) || 'image',
      bytes: Number(bytes) || 0,
      at: new Date(now()).toISOString(),
      ...(indexEntry ? { indexEntry } : {}),
    };
  }

  function trashOutput(id) {
    const item = findPaintLibraryItem(refresh().items, text(id, 80));
    if (!item) return { ok: false, code: 'PAINT_LIBRARY_NOT_FOUND', error: '作品库里没有这一条', hint: '刷新作品库再看' };
    const moved = movePaintFileToTrash({ root: config().outputDir, file: item.path, now: now() });
    if (!moved.ok) return moved;
    const trash = readTrash();
    const entry = trashEntryOf({
      category: 'output', to: moved.to, mediaType: item.mediaType,
      name: moved.name, bytes: moved.bytes, originalPath: moved.from,
    });
    trash.items.push(entry);
    writeTrash(trash);
    refresh({ force: true });
    return { ok: true, id: item.id, trashId: entry.id, trash: entry };
  }

  function restoreTrash(trashId) {
    const trash = readTrash();
    const entry = trash.items.find((item) => item.id === text(trashId, 100));
    if (!entry) return { ok: false, code: 'PAINT_TRASH_NOT_FOUND', error: '回收站里没有这一条', hint: '刷新后看回收站' };
    const restored = restorePaintFile({ trashPath: entry.trashPath, targetPath: entry.originalPath });
    if (!restored.ok) return restored;
    trash.items = trash.items.filter((item) => item.id !== entry.id);
    writeTrash(trash);
    if (entry.category === 'reference' && entry.indexEntry) {
      try {
        // 冲突改名时索引也要指向新路径，否则恢复出来的参考图看不见。
        restorePaintReferenceEntry({
          config: getConfig() || {},
          entry: { ...entry.indexEntry, path: restored.to, at: new Date(now()).toISOString() },
        });
      } catch {}
    }
    refresh({ force: true });
    return { ok: true, id: entry.id, path: restored.to, renamed: restored.renamed === true, category: entry.category };
  }

  function trashReference(id) {
    const wanted = text(id, 80);
    const refs = referenceItems();
    const indexEntry = refs.find((item) => paintMediaId(item.path, 'ref') === wanted);
    if (!indexEntry) return { ok: false, code: 'PAINT_LIBRARY_NOT_FOUND', error: '参考图库里没有这一条', hint: '刷新参考图再看' };
    const moved = movePaintFileToTrash({ root: paintInboxConfig(getConfig() || {}).root, file: indexEntry.path, now: now() });
    if (!moved.ok) return moved;
    if (indexEntry.metaMissing !== true) {
      try {
        removePaintReferenceEntry({ config: getConfig() || {}, path: moved.from });
      } catch {}
    }
    const trash = readTrash();
    const entry = trashEntryOf({
      category: 'reference', to: moved.to, mediaType: 'image',
      name: moved.name, bytes: moved.bytes, originalPath: moved.from,
      indexEntry: indexEntry.metaMissing === true ? null : indexEntry,
    });
    trash.items.push(entry);
    writeTrash(trash);
    return { ok: true, id: wanted, trashId: entry.id, trash: entry };
  }

  function listTrash() {
    return readTrash().items.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  // ── 参考图 ───────────────────────────────────────────────────────────────

  /** 索引里的参考图 + 收件箱里没进索引的散图（后者标 metaMissing）。 */
  function referenceItems() {
    let indexed = [];
    try { indexed = listPaintReferences({ config: getConfig() || {}, limit: MAX_REFERENCES }); } catch {}
    let orphans = [];
    try {
      orphans = scanPaintReferenceOrphans({
        root: paintInboxConfig(getConfig() || {}).root,
        indexed: indexed.map((item) => item.path),
        now: now(),
      });
    } catch {}
    return [...orphans, ...indexed];
  }

  function references(params = {}) {
    return queryPaintReferences({ ...params, items: referenceItems() });
  }

  // ── 媒体解析（文件服务用） ────────────────────────────────────────────────

  function thumbFileOf(id) {
    return path.join(paths.thumbs, `${id}.${paintThumbExt()}`);
  }

  function resolveMedia(id, variant = 'full') {
    const wanted = text(id, 80);
    if (!wanted) return { ok: false, code: 'PAINT_MEDIA_ID', error: '缺少媒体 id' };
    // 先读已落盘索引（页面刚刷新过），没有再扫一遍；两条路径最后都经过 realpath 守卫。
    const persisted = readIndex();
    const item = (persisted ? findPaintLibraryItem(persisted.items, wanted) : null)
      || findPaintLibraryItem(items(), wanted)
      || findPaintLibraryItem(
        referenceItems().map((entry) => ({
          id: paintMediaId(entry.path, 'ref'), path: entry.path, mediaType: 'image', mime: entry.mime, name: entry.name,
        })),
        wanted,
      );
    if (!item) return { ok: false, code: 'PAINT_MEDIA_NOT_FOUND', error: '媒体不在作品库/参考图里', hint: '刷新作品库再看' };
    let real = '';
    try { real = fs.realpathSync(item.path); } catch {
      return { ok: false, code: 'PAINT_MEDIA_GONE', error: '文件已经不在了', hint: '重建作品库索引' };
    }
    const conf = paintInboxConfig(getConfig() || {});
    const allowed = [conf.root, conf.outputDir, ...(variant === 'thumb' ? [paths.thumbs] : [])];
    if (!allowed.some((root) => isPathInsidePaintRoot(root, real))) {
      return { ok: false, code: 'PAINT_MEDIA_OUTSIDE', error: '媒体不在允许的目录里' };
    }
    if (variant === 'thumb') {
      const thumb = thumbFileOf(wanted);
      if (fs.existsSync(thumb)) return { ok: true, file: thumb, mime: 'image/jpeg', variant: 'thumb', mediaType: item.mediaType };
      const made = makePaintThumb({
        source: real, output: thumb, mediaType: item.mediaType, size: 360,
        ffmpeg: ffmpeg || ffmpegPath(), ...(run ? { run } : {}),
      });
      return made.ok
        ? { ok: true, file: thumb, mime: 'image/jpeg', variant: 'thumb', mediaType: item.mediaType }
        : { ...made, variant: 'thumb' };
    }
    return {
      ok: true, file: real, mime: item.mime || paintMimeOfFile(real), variant: 'full',
      mediaType: item.mediaType, name: item.name,
    };
  }

  function rebuild() {
    const value = refresh({ force: true });
    return { ok: true, total: value.items.length, stats: value.stats };
  }

  return {
    paths,
    refresh,
    list: items,
    query,
    storage,
    favorite,
    trashOutput,
    trashReference,
    restoreTrash,
    listTrash,
    references,
    resolveMedia,
    rebuild,
    ensureMigration,
    config,
    _readFavorites: readFavorites,
  };
}
