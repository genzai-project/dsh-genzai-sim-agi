/**
 * @file video/library.mjs
 * @role P54-R5 本地片库/合集/搜索：`data/video/library.json` 的读写、扫描、收藏、标签、回收站。
 * @exports LIBRARY_VERSION, libraryFile, libraryTrashFile, libraryTrashDir, isInsideVideosDir,
 *          emptyLibrary, normalizeLibrary, readLibrary, searchLibrary, scanLocal, addFromWatch,
 *          tagLibraryItem, collectLibraryItem, createLibraryCollection, removeLibraryItem, libraryStats
 * @note 只存元数据：本地视频仍在 `<数据根>/video/videos/`，B站 条目不下载、不复制视频。
 *       删除不硬删：本地文件移到 `<数据根>/video/trash/<YYYYMMDD>/`；B站 元数据写
 *       `library-trash-<YYYYMMDD>.json`。写入用 `withConfigLock` + 临时文件 rename（原子写）。
 *       路径守门：`file` 只允许 `videos/` 下一层、无 `..`、不跟链接；坏 JSON 不覆盖。
 *       纯逻辑可注入 `now/probe/ffmpeg/readRows/atomicWrite`，测试全部在临时数据根跑。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../../../../../src/config-lock.js';
import { videoPaths } from './store.mjs';
import { readRawWatchRows } from './qa.mjs';
import { VIDEO_EXTENSIONS, isInsideVideosRoot } from '../local-video.mjs';
import { probeVideo } from '../video-scan.mjs';
import { ffmpegPath } from '../ffmpeg.mjs';

export const LIBRARY_VERSION = 1;
const MAX_TAG = 40;
const MAX_TAGS = 20;
const MAX_TITLE = 200;
const MAX_NOTE = 1000;
const MAX_NAME = 40;
const MAX_FILE = 500;
const MAX_ITEMS = 5000;

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error: String(error ?? '').slice(0, 400), hint: String(hint ?? '').slice(0, 400), ...extra };
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function short(text, max = 200) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : Number(now);
  return Number.isFinite(value) ? value : Date.now();
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function dateStamp(ms) {
  const d = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function parseJsonText(text) {
  return JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
}

function videoRoot() {
  return videoPaths().root;
}

function videosDir() {
  return path.join(videoRoot(), 'videos');
}

/** `<数据根>/video/library.json`。 */
export function libraryFile() {
  return path.join(videoRoot(), 'library.json');
}

/** B站 删除元数据文件：`<数据根>/video/library-trash-<YYYYMMDD>.json`。 */
export function libraryTrashFile(ms = Date.now()) {
  return path.join(videoRoot(), `library-trash-${dateStamp(ms)}.json`);
}

/** 本地文件回收站：`<数据根>/video/trash/<YYYYMMDD>/`。 */
export function libraryTrashDir(ms = Date.now()) {
  return path.join(videoRoot(), 'trash', dateStamp(ms));
}

/** target 是否在 `<数据根>/video/videos/` 内（带分隔符比较；Windows 大小写不敏感）。 */
export function isInsideVideosDir(target, root = videosDir()) {
  return isInsideVideosRoot(target, root);
}

/** 空片库（version 1）。 */
export function emptyLibrary(now = Date.now) {
  const ms = nowMs(now);
  return {
    version: LIBRARY_VERSION,
    updatedAt: iso(ms),
    items: [],
    collections: [],
    scans: { lastAt: 0, found: 0, added: 0 },
  };
}

function normTags(value) {
  const list = Array.isArray(value)
    ? value
    : String(value ?? '').split(/[,，]/);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const tag = short(raw, MAX_TAG);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function normStringArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    const item = short(raw, 80);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = short(raw.id, 80);
  const kind = String(raw.kind ?? '');
  if (!id) return null;
  if (kind !== 'local' && kind !== 'bili') return null;
  if (kind === 'local' && !short(raw.file, MAX_FILE)) return null;
  if (kind === 'bili' && !/^BV[0-9A-Za-z]{10}$/.test(String(raw.bvid ?? ''))) return null;
  const item = {
    id,
    kind,
    title: short(raw.title, MAX_TITLE),
    durationSec: Math.max(0, asNumber(raw.durationSec, 0)),
    sizeBytes: Math.max(0, asNumber(raw.sizeBytes, 0)),
    tags: normTags(raw.tags),
    collections: normStringArray(raw.collections),
    note: short(raw.note, MAX_NOTE),
    cover: short(raw.cover, 400),
    addedAt: Math.max(0, asNumber(raw.addedAt, 0)),
    lastOpenedAt: Math.max(0, asNumber(raw.lastOpenedAt, 0)),
  };
  if (kind === 'local') item.file = short(raw.file, MAX_FILE).replace(/\\/g, '/');
  else item.bvid = String(raw.bvid);
  if (asNumber(raw.missingAt, 0) > 0) item.missingAt = Math.max(0, asNumber(raw.missingAt, 0));
  return item;
}

function normalizeCollection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = short(raw.id, 80);
  const name = short(raw.name, MAX_NAME);
  if (!id || !name) return null;
  return {
    id,
    name,
    createdAt: Math.max(0, asNumber(raw.createdAt, 0)),
    items: normStringArray(raw.items),
  };
}

/**
 * 归一化片库 JSON；不是对象/结构坏 → 抛 `LIBRARY_READ`（调用方映射成 `{ok:false}`）。
 * 未知字段丢弃；重复 id 只留第一条；缺 title 的条目允许（UI 显示文件名/BV）。
 */
export function normalizeLibrary(raw, now = Date.now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const error = new Error('library.json 不是对象');
    error.code = 'LIBRARY_READ';
    throw error;
  }
  const items = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.items) ? raw.items : []) {
    const item = normalizeItem(entry);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
    if (items.length >= MAX_ITEMS) break;
  }
  const collections = [];
  const colSeen = new Set();
  for (const entry of Array.isArray(raw.collections) ? raw.collections : []) {
    const collection = normalizeCollection(entry);
    if (!collection || colSeen.has(collection.id)) continue;
    colSeen.add(collection.id);
    collections.push(collection);
  }
  const scans = raw.scans && typeof raw.scans === 'object' ? raw.scans : {};
  return {
    version: LIBRARY_VERSION,
    updatedAt: short(raw.updatedAt, 40) || iso(nowMs(now)),
    items,
    collections,
    scans: {
      lastAt: Math.max(0, asNumber(scans.lastAt, 0)),
      found: Math.max(0, asNumber(scans.found, 0)),
      added: Math.max(0, asNumber(scans.added, 0)),
    },
  };
}

function readForWrite(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return normalizeLibrary(parseJsonText(text));
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyLibrary();
    const wrapped = new Error(`library.json 读不了/坏了：${String(error?.message ?? error).slice(0, 200)}`);
    wrapped.code = 'LIBRARY_READ';
    throw wrapped;
  }
}

/** 读片库（只读；不存在 = 空库；坏 JSON = LIBRARY_READ，不覆盖）。 */
export function readLibrary({ file = '' } = {}) {
  const target = String(file || libraryFile());
  try {
    const text = fs.readFileSync(target, 'utf8');
    return { ok: true, file: target, data: normalizeLibrary(parseJsonText(text)), empty: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, file: target, data: emptyLibrary(), empty: true };
    return fail('LIBRARY_READ', `片库读不了/坏了：${String(error?.message ?? error).slice(0, 200)}`, '先备份 data/video/library.json，再修 JSON 或删掉重建；不会自动覆盖');
  }
}

function writeJsonAtomic(file, data, { atomicWrite = null } = {}) {
  if (typeof atomicWrite === 'function') {
    const result = atomicWrite(file, data);
    if (result === false) {
      const error = new Error('atomicWrite 返回 false');
      error.code = 'LIBRARY_WRITE';
      throw error;
    }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

function withLibraryLock(fn, { timeoutMs = 3000 } = {}) {
  return withConfigLock(libraryFile(), fn, { timeoutMs });
}

/**
 * 在片库锁内读-改-写；失败统一转 `{ok:false,code,error,hint}`。
 * @param {(data:object)=>{ok?:boolean,[key:string]:any}} fn
 */
function mutate(fn, { atomicWrite = null, now = Date.now, timeoutMs = 3000 } = {}) {
  try {
    return withLibraryLock(() => {
      const data = readForWrite(libraryFile());
      const result = fn(data);
      if (result && result.ok === false) return result;
      data.version = LIBRARY_VERSION;
      data.updatedAt = iso(nowMs(now));
      writeJsonAtomic(libraryFile(), data, { atomicWrite });
      return { ok: true, data, ...(result || {}) };
    }, { timeoutMs });
  } catch (error) {
    const code = String(error?.code || 'LIBRARY_WRITE');
    if (code === 'LIBRARY_READ' || code === 'LIBRARY_WRITE' || code === 'LIBRARY_PATH' || code === 'LIBRARY_FILE') {
      return fail(code, error?.message || '片库写入失败', code === 'LIBRARY_READ'
        ? '先备份 data/video/library.json，再修 JSON 或删掉重建'
        : '检查 data/video 可写、没有别的进程长期占用 library.json.lock');
    }
    return fail('LIBRARY_WRITE', `片库写入失败：${String(error?.message ?? error).slice(0, 240)}`, '检查 data/video 可写、锁文件是否可删；重试一次');
  }
}

function coverRelative(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/');
  if (!text || text.startsWith('/') || text.includes('..')) return '';
  const abs = path.resolve(videoRoot(), text);
  if (!isInsideVideosRoot(abs, videoRoot())) return '';
  return text;
}

function collectionLabel(collection) {
  return String(collection?.name ?? collection?.id ?? '');
}

/**
 * 搜索/列表：title/note/tags/合集名 子串（大小写不敏感），条件 AND。
 * @param {{q?:string, tag?:string, collection?:string, kind?:string}} query
 */
export function searchLibrary({ q = '', tag = '', collection = '', kind = '' } = {}) {
  const loaded = readLibrary();
  if (!loaded.ok) return loaded;
  const query = String(q ?? '').trim().toLowerCase();
  const tagNeedle = String(tag ?? '').trim().toLowerCase();
  const colNeedle = String(collection ?? '').trim().toLowerCase();
  const kindNeedle = String(kind ?? '').trim();
  if (kindNeedle && kindNeedle !== 'local' && kindNeedle !== 'bili') {
    return fail('LIBRARY_ID', `kind 只能是 local / bili（收到 ${kindNeedle}）`, '不传 kind = 全部');
  }
  const colName = new Map(loaded.data.collections.map((item) => [item.id, item.name]));
  const items = loaded.data.items.filter((item) => {
    if (kindNeedle && item.kind !== kindNeedle) return false;
    if (tagNeedle && !item.tags.some((value) => value.toLowerCase() === tagNeedle)) return false;
    if (colNeedle) {
      const byId = item.collections.some((id) => id.toLowerCase() === colNeedle);
      const byName = item.collections.some((id) => String(colName.get(id) ?? '').toLowerCase() === colNeedle);
      if (!byId && !byName) return false;
    }
    if (!query) return true;
    const haystack = [
      item.title, item.note, ...item.tags,
      ...item.collections.map((id) => `${id} ${colName.get(id) ?? ''}`),
    ].join(' ').toLowerCase();
    return haystack.includes(query);
  });
  return {
    ok: true,
    file: loaded.file,
    version: loaded.data.version,
    root: videoRoot(),
    items,
    total: loaded.data.items.length,
    filtered: items.length,
    collections: loaded.data.collections,
    scans: loaded.data.scans,
  };
}

function sidecarInfo(file) {
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const side = path.join(path.dirname(file), `${base}.json`);
  try {
    const raw = parseJsonText(fs.readFileSync(side, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, warning: `sidecar 不是对象：${base}.json` };
    return {
      ok: true,
      title: short(raw.title, MAX_TITLE),
      tags: normTags(raw.tags),
      note: short(raw.note, MAX_NOTE),
      cover: coverRelative(raw.cover),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true };
    return { ok: false, warning: `sidecar 读不了：${base}.json（${String(error?.message ?? error).slice(0, 80)}）` };
  }
}

function probeDuration(file, { probe = null, ffmpeg = '' } = {}) {
  try {
    const result = typeof probe === 'function' ? probe(file) : probeVideo(ffmpeg, file);
    if (!result || result.ok !== true) return { duration: 0, width: 0, height: 0, error: String(result?.error ?? '探针失败') };
    return {
      duration: Math.max(0, asNumber(result.duration, 0)),
      width: Math.max(0, asNumber(result.width, 0)),
      height: Math.max(0, asNumber(result.height, 0)),
      error: '',
    };
  } catch (error) {
    return { duration: 0, width: 0, height: 0, error: String(error?.message ?? error).slice(0, 120) };
  }
}

function itemIdForFile(fileRel) {
  return `lib-l-${crypto.createHash('sha1').update(fileRel).digest('hex').slice(0, 10)}`;
}

/**
 * 扫 `<数据根>/video/videos/`（一层、不递归、不跟链接），按 `file` 幂等 upsert。
 * 文件消失只标 `missingAt`，不删条目；同名 sidecar `<name>.json` 可给 title/tags/note/cover。
 * @param {{probe?:Function, ffmpeg?:string, now?:Function, atomicWrite?:Function}} [opts]
 */
export function scanLocal({ probe = null, ffmpeg = '', now = Date.now, atomicWrite = null } = {}) {
  const root = videosDir();
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, root, found: 0, added: 0, missing: 0, total: 0, items: [], warnings: ['videos/ 目录不存在；先建目录或放视频'] };
    }
    return fail('LIBRARY_FILE', `列不了 ${root}：${String(error?.message ?? error).slice(0, 200)}`, '检查 <数据根>/video/videos 是否存在/可读');
  }
  const files = [];
  const warnings = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!VIDEO_EXTENSIONS.includes(ext)) continue;
    const file = path.join(root, entry.name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      files.push({ name: entry.name, file, size: stat.size });
    } catch (error) {
      warnings.push(`跳过 ${entry.name}：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }
  const ffmpegBin = ffmpeg || ffmpegPath() || '';
  const ms = nowMs(now);
  const result = mutate((data) => {
    const existingByFile = new Map(data.items.filter((item) => item.kind === 'local' && item.file).map((item) => [item.file, item]));
    const seen = new Set();
    let added = 0;
    let missing = 0;
    for (const entry of files) {
      const fileRel = `videos/${entry.name}`;
      seen.add(fileRel);
      const existing = existingByFile.get(fileRel);
      const side = sidecarInfo(entry.file);
      if (side.warning) warnings.push(side.warning);
      const probed = probeDuration(entry.file, { probe, ffmpeg: ffmpegBin });
      if (probed.error) warnings.push(`${entry.name} 时长读不出：${probed.error}`);
      const next = {
        id: existing?.id || itemIdForFile(fileRel),
        kind: 'local',
        file: fileRel,
        title: side.title || existing?.title || entry.name.replace(/\.[^.]+$/, ''),
        durationSec: probed.duration || existing?.durationSec || 0,
        sizeBytes: entry.size,
        tags: side.ok && side.tags?.length ? side.tags : (existing?.tags || []),
        collections: existing?.collections || [],
        note: side.ok && side.note ? side.note : (existing?.note || ''),
        cover: side.ok && side.cover ? side.cover : (existing?.cover || ''),
        addedAt: existing?.addedAt || ms,
        lastOpenedAt: existing?.lastOpenedAt || 0,
      };
      if (existing) Object.assign(existing, next);
      else { data.items.push(next); added += 1; }
      if (existing?.missingAt) delete existing.missingAt;
    }
    for (const item of data.items) {
      if (item.kind !== 'local' || !item.file || seen.has(item.file)) continue;
      if (!item.missingAt) { item.missingAt = ms; missing += 1; }
    }
    data.scans = { lastAt: ms, found: files.length, added };
    return { added, missing, found: files.length };
  }, { atomicWrite, now });
  if (!result.ok) return result;
  return {
    ok: true,
    root,
    found: result.found,
    added: result.added,
    missing: result.missing,
    total: result.data.items.length,
    items: result.data.items,
    warnings,
  };
}

/**
 * 从观看历史把 B站 片收进片库：只存元数据，不下载、不复制视频。
 * @param {string} bvid
 * @param {{rows?:Array, now?:Function, atomicWrite?:Function}} [opts]
 */
export function addFromWatch(bvid, { rows = null, now = Date.now, atomicWrite = null } = {}) {
  const id = String(bvid ?? '').trim();
  if (!/^BV[0-9A-Za-z]{10}$/.test(id)) {
    return fail('LIBRARY_ID', `不是合法 BV 号：${id || '(empty)'}`, '示例 BV1YheXzrEAw');
  }
  let list = rows;
  if (!Array.isArray(list)) {
    try { list = readRawWatchRows({ limit: 500 }); } catch (error) {
      return fail('LIBRARY_READ', `读观看历史失败：${String(error?.message ?? error).slice(0, 160)}`, '检查角色观看历史文件');
    }
  }
  const record = list.find((item) => String(item?.bvid ?? '') === id)
    || list.find((item) => String(item?.bvid ?? '').toLowerCase() === id.toLowerCase());
  if (!record) {
    return fail('LIBRARY_NOT_FOUND', `观看历史里没有 ${id}`, '先 video watch 看一遍，再收进片库');
  }
  const ms = nowMs(now);
  const mp = videoPaths();
  let cover = '';
  const candidates = [path.join(videoRoot(), 'shots', 'covers', `${id}.jpg`)];
  if (mp.activeShots) candidates.push(path.join(mp.activeShots, 'covers', `${id}.jpg`));
  for (const candidate of candidates) {
    try {
      if (!candidate || !fs.statSync(candidate).isFile()) continue;
      const rel = path.relative(videoRoot(), candidate).replace(/\\/g, '/');
      if (!rel.startsWith('..')) { cover = rel; break; }
    } catch {}
  }
  const lastOpened = Date.parse(String(record.at ?? '')) || 0;
  const result = mutate((data) => {
    let item = data.items.find((entry) => entry.kind === 'bili' && entry.bvid === id);
    const added = !item;
    if (!item) {
      item = {
        id: `lib-b-${id}`,
        kind: 'bili',
        bvid: id,
        title: short(record.title, MAX_TITLE) || id,
        durationSec: Math.max(0, asNumber(record.duration, 0)),
        sizeBytes: 0,
        tags: [],
        collections: [],
        note: '',
        cover,
        addedAt: ms,
        lastOpenedAt: lastOpened,
      };
      data.items.push(item);
    } else {
      item.title = short(record.title, MAX_TITLE) || item.title || id;
      item.durationSec = Math.max(0, asNumber(record.duration, item.durationSec));
      if (cover) item.cover = cover;
      if (lastOpened) item.lastOpenedAt = lastOpened;
    }
    return { added, item };
  }, { atomicWrite, now });
  if (!result.ok) return result;
  return { ok: true, added: result.added, item: result.item, total: result.data.items.length };
}

function findItem(data, id) {
  const text = String(id ?? '').trim();
  if (!text) return { error: fail('LIBRARY_ID', '缺少 id', '先 library list 看 id') };
  const item = data.items.find((entry) => entry.id === text);
  if (!item) return { error: fail('LIBRARY_NOT_FOUND', `片库里没有 ${text}`, '先 library list / search 找 id') };
  return { item };
}

/**
 * 给条目加/改/删标签。`mode`：`add`（默认，取并集）/ `set` / `remove`。
 * @param {string} id
 * @param {string[]|string} tags
 * @param {{mode?:'add'|'set'|'remove', now?:Function, atomicWrite?:Function}} [opts]
 */
export function tagLibraryItem(id, tags, { mode = 'add', now = Date.now, atomicWrite = null } = {}) {
  const list = normTags(tags);
  if (!list.length) return fail('LIBRARY_ID', '标签不能为空', '最多 20 个、每个 ≤40 字');
  if (!['add', 'set', 'remove'].includes(mode)) return fail('LIBRARY_ID', `mode 只能是 add/set/remove（收到 ${mode}）`, '默认 add');
  const result = mutate((data) => {
    const hit = findItem(data, id);
    if (hit.error) return hit.error;
    const item = hit.item;
    if (mode === 'set') item.tags = list;
    else if (mode === 'remove') {
      const drop = new Set(list.map((value) => value.toLowerCase()));
      item.tags = item.tags.filter((value) => !drop.has(value.toLowerCase()));
    } else {
      const have = new Set(item.tags.map((value) => value.toLowerCase()));
      for (const tag of list) {
        if (have.has(tag.toLowerCase())) continue;
        have.add(tag.toLowerCase());
        item.tags.push(tag);
      }
      if (item.tags.length > MAX_TAGS) item.tags = item.tags.slice(0, MAX_TAGS);
    }
    return { item };
  }, { atomicWrite, now });
  if (!result.ok) return result;
  return { ok: true, item: result.item, tags: result.item.tags };
}

function findCollection(data, value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return data.collections.find((collection) => collection.id === text)
    || data.collections.find((collection) => collection.name.toLowerCase() === text.toLowerCase())
    || null;
}

/**
 * 把条目加进合集（合集必须已存在；按 id 或名字找）。
 * @param {string} id
 * @param {string} collection
 */
export function collectLibraryItem(id, collection, { now = Date.now, atomicWrite = null } = {}) {
  const name = String(collection ?? '').trim();
  if (!name) return fail('LIBRARY_COLLECTION', '缺少合集 id/名字', '先 library collection "周末看" 建一个');
  const result = mutate((data) => {
    const hit = findItem(data, id);
    if (hit.error) return hit.error;
    const target = findCollection(data, name);
    if (!target) return fail('LIBRARY_COLLECTION', `没有这个合集：${name}`, '先 library collection "<名字>" 建合集');
    if (!target.items.includes(hit.item.id)) target.items.push(hit.item.id);
    if (!hit.item.collections.includes(target.id)) hit.item.collections.push(target.id);
    return { item: hit.item, collection: target };
  }, { atomicWrite, now });
  if (!result.ok) return result;
  return { ok: true, item: result.item, collection: result.collection };
}

/** 新建合集（同名不重复建）。 */
export function createLibraryCollection(name, { now = Date.now, atomicWrite = null } = {}) {
  const text = short(name, MAX_NAME);
  if (!text) return fail('LIBRARY_COLLECTION', '合集名不能为空', '最多 40 字');
  const ms = nowMs(now);
  const result = mutate((data) => {
    const exists = data.collections.find((collection) => collection.name.toLowerCase() === text.toLowerCase());
    if (exists) return { collection: exists, duplicate: true };
    const id = `col-${dateStamp(ms)}-${crypto.createHash('sha1').update(`${text}\u0000${ms}\u0000${process.pid}`).digest('hex').slice(0, 6)}`;
    const collection = { id, name: text, createdAt: ms, items: [] };
    data.collections.push(collection);
    return { collection, duplicate: false };
  }, { atomicWrite, now });
  if (!result.ok) return result;
  return { ok: true, collection: result.collection, duplicate: result.duplicate === true };
}

function safeItemFile(item) {
  const rel = String(item?.file ?? '').replace(/\\/g, '/');
  if (!rel) return { error: fail('LIBRARY_PATH', '条目没有 file', '重新 scanLocal') };
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('..')) {
    return { error: fail('LIBRARY_PATH', `file 不是安全的 videos/ 相对路径：${rel}`, '只允许 videos/<文件名>') };
  }
  if (!/^videos\/[^/]+$/.test(rel)) {
    return { error: fail('LIBRARY_PATH', `file 只允许 videos/ 下一层：${rel}`, '不递归、不跟链接') };
  }
  const abs = path.resolve(videoRoot(), rel);
  if (!isInsideVideosDir(abs)) {
    return { error: fail('LIBRARY_PATH', `file 不在 <数据根>/video/videos/ 内：${rel}`, '检查片库条目') };
  }
  return { file: abs, rel };
}

function uniqueTrashPath(dir, base) {
  let target = path.join(dir, base);
  let index = 2;
  while (fs.existsSync(target)) {
    target = path.join(dir, `${path.basename(base, path.extname(base))}-${index}${path.extname(base)}`);
    index += 1;
    if (index > 100) break;
  }
  return target;
}

function appendBiliTrash(item, ms) {
  const file = libraryTrashFile(ms);
  try {
    return withConfigLock(file, () => {
      let data = { version: 1, updatedAt: iso(ms), entries: [] };
      try {
        const raw = parseJsonText(fs.readFileSync(file, 'utf8'));
        if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) data = { ...raw, entries: raw.entries };
      } catch {}
      data.version = 1;
      data.updatedAt = iso(ms);
      data.entries.push({ ...item, removedAt: ms });
      if (data.entries.length > 500) data.entries = data.entries.slice(-500);
      writeJsonAtomic(file, data);
      return { ok: true, file };
    }, { timeoutMs: 3000 });
  } catch (error) {
    return fail('LIBRARY_WRITE', `B站 垃圾元数据写不了：${String(error?.message ?? error).slice(0, 200)}`, '检查 data/video 可写');
  }
}

/**
 * 删除条目：本地文件移到 trash（不硬删）；B站 只把元数据写进 library-trash-<date>.json。
 * 成功后从 items/collections 里移除该条目。
 * @param {string} id
 */
export function removeLibraryItem(id, { now = Date.now, atomicWrite = null } = {}) {
  const ms = nowMs(now);
  const loaded = readLibrary();
  if (!loaded.ok) return loaded;
  const found = loaded.data.items.find((item) => item.id === String(id ?? '').trim());
  if (!found) return fail('LIBRARY_NOT_FOUND', `片库里没有 ${String(id ?? '').trim()}`, '先 library list 找 id');
  let movedTo = '';
  let trash = '';
  if (found.kind === 'local') {
    const safe = safeItemFile(found);
    if (safe.error) return safe.error;
    let stat = null;
    try { stat = fs.lstatSync(safe.file); } catch {}
    if (!stat || !stat.isFile()) return fail('LIBRARY_FILE', `本地文件不在了：${safe.rel}`, '先 scan 标 missing，或手动确认文件');
    const dir = libraryTrashDir(ms);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
      return fail('LIBRARY_FILE', `建回收站失败：${String(error?.message ?? error).slice(0, 160)}`, '检查 data/video/trash 可写');
    }
    const target = uniqueTrashPath(dir, path.basename(safe.file));
    try {
      fs.renameSync(safe.file, target);
    } catch (error) {
      if (error?.code !== 'EXDEV') {
        return fail('LIBRARY_FILE', `移动文件到回收站失败：${String(error?.message ?? error).slice(0, 160)}`, '检查文件占用/权限');
      }
      try { fs.copyFileSync(safe.file, target); fs.rmSync(safe.file, { force: true }); } catch (error2) {
        return fail('LIBRARY_FILE', `复制到回收站失败：${String(error2?.message ?? error2).slice(0, 160)}`, '检查文件占用/权限');
      }
    }
    movedTo = target;
    trash = 'file';
  } else {
    const written = appendBiliTrash(found, ms);
    if (!written.ok) return written;
    movedTo = written.file;
    trash = 'metadata';
  }
  const removed = mutate((data) => {
    const index = data.items.findIndex((item) => item.id === found.id);
    if (index < 0) return fail('LIBRARY_NOT_FOUND', `片库里已经没有 ${found.id}`, '刷新后再看');
    data.items.splice(index, 1);
    for (const collection of data.collections) {
      collection.items = collection.items.filter((value) => value !== found.id);
    }
    return { item: found };
  }, { atomicWrite, now });
  if (!removed.ok) return removed;
  return { ok: true, removed: removed.item, movedTo, trash, total: removed.data.items.length };
}

/** 片库统计。 */
export function libraryStats() {
  const loaded = readLibrary();
  if (!loaded.ok) return loaded;
  const { items, collections, scans } = loaded.data;
  const tags = new Set();
  for (const item of items) for (const tag of item.tags) tags.add(tag.toLowerCase());
  return {
    ok: true,
    root: videoRoot(),
    total: items.length,
    local: items.filter((item) => item.kind === 'local').length,
    bili: items.filter((item) => item.kind === 'bili').length,
    missing: items.filter((item) => item.missingAt).length,
    tagged: items.filter((item) => item.tags.length > 0).length,
    tags: tags.size,
    collections: collections.length,
    collectionItems: collections.reduce((sum, collection) => sum + collection.items.length, 0),
    scans,
  };
}
