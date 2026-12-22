/**
 * @file src/paint-library.js
 * @role 画画作品库纯逻辑（P43-R6）：扫描成片目录/读 sidecar/增量索引/筛选分页/存储统计/参考图
 * @exports PAINT_LIBRARY_EXTS, PAINT_THUMB_SIZE,
 *          paintMediaTypeOfFile, paintMimeOfFile, paintMediaId, readPaintSidecar,
 *          buildPaintLibraryItem, scanPaintLibrary, queryPaintLibrary, summarizePaintLibrary,
 *          findPaintLibraryItem, buildPaintReferenceItem, scanPaintReferenceOrphans, queryPaintReferences
 * @depends node:fs/node:path/node:crypto、./paint-inbox.js（只读）
 * @note 索引写 data/paint/，不写成片目录；跳过 `_trash`、隐藏目录和符号链接；
 *       缺 sidecar 的孤儿文件也收（metaMissing）；不返回 base64。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PAINT_LIBRARY_EXTS = Object.freeze({
  image: Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']),
  video: Object.freeze(['mp4', 'webm', 'mov']),
  music: Object.freeze(['flac', 'wav', 'mp3', 'm4a', 'ogg']),
});

const MEDIA_BY_EXT = new Map();
for (const [media, exts] of Object.entries(PAINT_LIBRARY_EXTS)) {
  for (const ext of exts) MEDIA_BY_EXT.set(ext, media);
}

const MIME_BY_EXT = Object.freeze({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  flac: 'audio/flac', wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg',
});

export const PAINT_THUMB_SIZE = 360;
const MAX_LIBRARY_ITEMS = 2000;
const MAX_PROMPT = 4000;

function text(value, max = 200) {
  return String(value ?? '').slice(0, max);
}

function lower(value) {
  return String(value ?? '').replace(/\\/g, '/').toLowerCase();
}

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''));
  return m ? m[1].toLowerCase() : '';
}

/** 文件扩展名 → image/video/music；不认识返回空串。 */
export function paintMediaTypeOfFile(name) {
  return MEDIA_BY_EXT.get(extOf(name)) || '';
}

/** 扩展名 → Content-Type；未知回 application/octet-stream。 */
export function paintMimeOfFile(name) {
  return MIME_BY_EXT[extOf(name)] || 'application/octet-stream';
}

/** 不透明 id：作用域 + 真实路径短哈希；页面/接口不暴露绝对路径。 */
export function paintMediaId(realPath, scope = 'out') {
  const clean = lower(path.resolve(String(realPath || '')));
  const hash = crypto.createHash('sha1').update(clean).digest('hex').slice(0, 20);
  return `${scope === 'ref' ? 'ref' : 'out'}_${hash}`;
}

/** 成片 sidecar（`<file>.json`）；缺/坏返回 null，不抛。 */
export function readPaintSidecar(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

function characterFromFile(name) {
  const base = path.basename(String(name || '')).replace(/\.[A-Za-z0-9]{1,8}$/, '');
  const hit = /^(.+?)_\d{3,}$/.exec(base);
  return hit ? text(hit[1], 40) : '';
}

/** 单条成片 → 索引条目；sidecar 缺字段用扩展名/文件名兜底。 */
export function buildPaintLibraryItem({ file, stat, sidecar = null, scope = 'out', now = Date.now() } = {}) {
  const abs = path.resolve(String(file || ''));
  const mediaType = text(sidecar?.mediaType, 10) === 'audio'
    ? 'music'
    : (paintMediaTypeOfFile(abs) || text(sidecar?.mediaType, 10) || 'image');
  const at = text(sidecar?.at || '', 40) || new Date(Number(stat?.mtimeMs) || now).toISOString();
  const prompt = text(sidecar?.prompt ?? sidecar?.tags ?? '', MAX_PROMPT);
  const characterName = text(sidecar?.characterName || sidecar?.character || characterFromFile(abs), 40);
  const characterId = text(sidecar?.characterId || '', 80);
  return {
    id: paintMediaId(abs, scope),
    scope: scope === 'ref' ? 'ref' : 'out',
    path: abs,
    name: path.basename(abs),
    mediaType,
    kind: text(sidecar?.kind || mediaType, 40),
    model: text(sidecar?.model || '', 80),
    // P80-S8：Tela 成片 sidecar 写 params.engine='tela'；旧作品没有就不写，页面不猜。
    ...(sidecar?.params?.engine ? { engine: text(sidecar.params.engine, 16) } : {}),
    // P59-R14：作品归属两处都写——sidecar 的 characterId/characterName 落到库条目；
    // 旧作品没有 characterId → 未归属（ownerUnassigned），不按文件名猜。
    character: characterName,
    ...(characterId ? { characterId } : {}),
    ...(characterName ? { characterName } : {}),
    ...(characterId ? {} : { ownerUnassigned: true }),
    at,
    date: at.slice(0, 10),
    bytes: Number(stat?.size) || Number(sidecar?.bytes) || 0,
    mtimeMs: Number(stat?.mtimeMs) || 0,
    width: Number(sidecar?.width) || 0,
    height: Number(sidecar?.height) || 0,
    durationSec: Number(sidecar?.durationSec) || 0,
    fps: Number(sidecar?.fps) || 0,
    seed: Number(sidecar?.seed) || 0,
    mime: text(sidecar?.mime, 60) || paintMimeOfFile(abs),
    prompt,
    promptPreview: text(prompt, 120),
    metaMissing: !sidecar,
    ...(sidecar?.commandId ? { commandId: text(sidecar.commandId, 80) } : {}),
    ...(sidecar?.parentJobId ? { parentJobId: text(sidecar.parentJobId, 60) } : {}),
    ...(sidecar?.warning ? { warning: text(sidecar.warning, 300) } : {}),
    ...(sidecar?.tags && sidecar?.mediaType === 'audio' ? { tags: text(sidecar.tags, 300) } : {}),
  };
}

/** 作品库 id → 路径映射用；按 id 找一条。 */
export function findPaintLibraryItem(items, id) {
  const wanted = text(id, 80);
  if (!wanted) return null;
  return (Array.isArray(items) ? items : []).find((item) => item?.id === wanted) || null;
}

function walkMediaFiles(root, { max = MAX_LIBRARY_ITEMS } = {}) {
  const out = [];
  const stack = [String(root || '')];
  while (stack.length && out.length < max) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (out.length >= max) break;
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, name);
      if (entry.isDirectory()) {
        if (name.toLowerCase() === '_trash' || name.startsWith('.')) continue;
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (name.startsWith('.')) continue;
      if (!paintMediaTypeOfFile(name)) continue;
      out.push(abs);
    }
  }
  return out;
}

/**
 * 扫描成片目录，按 realpath + mtime + size 增量更新。
 * @param {{config?:object, previous?:object[], now?:number}} input
 */
export function scanPaintLibrary({ config = {}, previous = [], now = Date.now() } = {}) {
  const paint = config?.subsystems?.paint && typeof config.subsystems.paint === 'object'
    ? config.subsystems.paint
    : (config?.paint && typeof config.paint === 'object' ? config.paint : config);
  const outputDir = String(paint?.outputDir || '').trim();
  const prevByPath = new Map();
  for (const item of Array.isArray(previous) ? previous : []) {
    if (item?.path) prevByPath.set(lower(item.path), item);
  }
  const items = [];
  let reused = 0;
  let sidecars = 0;
  let metaMissing = 0;
  if (outputDir) {
    for (const file of walkMediaFiles(outputDir)) {
      let real = file;
      let stat;
      try {
        real = fs.realpathSync(file);
        stat = fs.statSync(real);
      } catch {
        continue;
      }
      const key = lower(real);
      const prev = prevByPath.get(key);
      if (prev && Number(prev.mtimeMs) === Number(stat.mtimeMs) && Number(prev.bytes) === Number(stat.size)) {
        items.push({ ...prev });
        reused += 1;
        continue;
      }
      const sidecar = readPaintSidecar(real);
      if (sidecar) sidecars += 1;
      else metaMissing += 1;
      items.push(buildPaintLibraryItem({ file: real, stat, sidecar, scope: 'out', now }));
    }
  }
  items.sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.name.localeCompare(b.name));
  return {
    version: 1,
    updatedAt: new Date(Number(now) || Date.now()).toISOString(),
    items,
    stats: { total: items.length, reused, sidecars, metaMissing, truncated: items.length >= MAX_LIBRARY_ITEMS },
  };
}

function includes(haystack, needle) {
  return lower(haystack).includes(lower(needle));
}

function normalizePageSize(value, fallback = 40) {
  const n = Math.round(Number(value) || Number(fallback) || 40);
  return Math.min(100, Math.max(12, n));
}

function facetCounts(list, key) {
  const counts = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item?.[key] ?? '').trim();
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/**
 * 作品库筛选/搜索/分页；收藏状态由 meta 注入。facets 用搜索/日期后的集合算，切筛选不会把选项弄没。
 * @param {{items:object[], favorites?:object, page?:number, pageSize?:number,
 *   mediaType?:string, kind?:string, model?:string, character?:string,
 *   search?:string, favoriteOnly?:boolean, dateFrom?:string, dateTo?:string, sort?:string}} input
 */
export function queryPaintLibrary(input = {}) {
  const favorites = input.favorites && typeof input.favorites === 'object' ? input.favorites : {};
  const mediaType = String(input.mediaType || '').trim();
  const kind = String(input.kind || '').trim();
  const model = String(input.model || '').trim();
  const character = String(input.character || '').trim();
  const characterId = String(input.characterId || '').trim();
  const allCharacters = characterId === '*' || characterId === 'all';
  const unassigned = input.unassigned === true;
  const search = String(input.search || '').trim();
  const dateFrom = String(input.dateFrom || '').trim();
  const dateTo = String(input.dateTo || '').trim();
  const favoriteOnly = input.favoriteOnly === true;
  const base = (Array.isArray(input.items) ? input.items : []).filter((item) => {
    if (dateFrom && String(item.date || '') < dateFrom) return false;
    if (dateTo && String(item.date || '') > dateTo) return false;
    if (favoriteOnly && !favorites[item.id]) return false;
    if (search) {
      const hit = includes(item.name, search) || includes(item.prompt, search)
        || includes(item.character, search) || includes(item.model, search);
      if (!hit) return false;
    }
    return true;
  });
  const facets = {
    mediaTypes: facetCounts(base, 'mediaType'),
    models: facetCounts(base, 'model'),
    characters: facetCounts(base, 'character'),
    // P59-R14：按角色 id 的筛选项（name 只用于显示；重名/未归属不会被硬塞）。
    characterIds: (() => {
      const counts = new Map();
      for (const item of base) {
        const id = String(item?.characterId ?? '').trim();
        if (!id) continue;
        const prev = counts.get(id) || { value: id, count: 0, name: String(item?.characterName || item?.character || id) };
        prev.count += 1;
        counts.set(id, prev);
      }
      return [...counts.values()].sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)));
    })(),
    unassigned: base.filter((item) => !String(item?.characterId ?? '').trim()).length,
  };
  let items = base.filter((item) => {
    if (unassigned) return !String(item.characterId ?? '').trim();
    if (!allCharacters && characterId && String(item.characterId ?? '') !== characterId) return false;
    if (mediaType && item.mediaType !== mediaType) return false;
    if (kind && item.kind !== kind) return false;
    if (model && item.model !== model) return false;
    if (character && item.character !== character) return false;
    return true;
  });
  const sort = String(input.sort || 'newest');
  if (sort === 'oldest') items.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.name.localeCompare(b.name));
  else if (sort === 'name') items.sort((a, b) => a.name.localeCompare(b.name));
  else items.sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.name.localeCompare(b.name));
  const pageSize = normalizePageSize(input.pageSize);
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.round(Number(input.page) || 1)));
  const start = (page - 1) * pageSize;
  return {
    total: items.length,
    page,
    pageSize,
    pages,
    facets,
    items: items.slice(start, start + pageSize).map((item) => ({ ...item, favorite: Boolean(favorites[item.id]) })),
  };
}

/** 存储占用：总数量/总大小 + 按类型。 */
export function summarizePaintLibrary(items, { warnBytes = 0 } = {}) {
  const byMedia = {};
  let bytes = 0;
  let count = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const media = ['image', 'video', 'music'].includes(item?.mediaType) ? item.mediaType : 'image';
    const bucket = byMedia[media] || { count: 0, bytes: 0 };
    bucket.count += 1;
    bucket.bytes += Math.max(0, Number(item?.bytes) || 0);
    byMedia[media] = bucket;
    bytes += Math.max(0, Number(item?.bytes) || 0);
    count += 1;
  }
  const limit = Math.max(0, Number(warnBytes) || 0);
  return { count, bytes, byMedia, warnBytes: limit, warn: limit > 0 && bytes > limit };
}

/** 参考图索引条目 → 统一视图（id/缩略图由路由补）。 */
export function buildPaintReferenceItem(entry = {}) {
  const abs = path.resolve(String(entry.path || ''));
  const at = text(entry.at || '', 40) || new Date(0).toISOString();
  return {
    id: paintMediaId(abs, 'ref'),
    scope: 'ref',
    path: abs,
    name: path.basename(abs),
    mediaType: 'image',
    kind: 'reference',
    model: '',
    character: text(entry.character || '', 40),
    source: text(entry.source || '', 40),
    at,
    date: at.slice(0, 10),
    bytes: Number(entry.bytes) || 0,
    width: Number(entry.width) || 0,
    height: Number(entry.height) || 0,
    durationSec: 0,
    fps: 0,
    mime: text(entry.mime, 60) || paintMimeOfFile(abs),
    prompt: text(entry.caption || '', 300),
    promptPreview: text(entry.caption || '', 120),
    metaMissing: entry.metaMissing === true,
    favorite: false,
  };
}

/**
 * 收件箱里没进 index.json 的散图（R6）：也收进参考图库，标 metaMissing。
 * 结构与索引条目一致，供 queryPaintReferences 直接消费。
 */
export function scanPaintReferenceOrphans({ root = '', indexed = [], now = Date.now() } = {}) {
  const base = String(root || '').trim();
  if (!base) return [];
  const known = new Set((Array.isArray(indexed) ? indexed : []).map((item) => lower(item?.path || item)));
  const items = [];
  for (const file of walkMediaFiles(base)) {
    if (paintMediaTypeOfFile(file) !== 'image') continue;
    let real = file;
    let stat;
    try { real = fs.realpathSync(file); stat = fs.statSync(real); } catch { continue; }
    if (known.has(lower(real))) continue;
    const rel = path.relative(base, real);
    const parts = rel.split(path.sep);
    const source = parts.length > 2 ? text(parts[0], 40) : '参考图';
    items.push({
      path: real,
      source,
      character: '',
      at: new Date(Number(stat.mtimeMs) || now).toISOString(),
      bytes: Number(stat.size) || 0,
      width: 0,
      height: 0,
      mime: paintMimeOfFile(real),
      caption: '',
      metaMissing: true,
    });
  }
  return items;
}

/** 参考图筛选/分页：来源/角色/搜索；facets 用搜索后的集合算。 */
export function queryPaintReferences(input = {}) {
  const source = String(input.source || '').trim();
  const character = String(input.character || '').trim();
  const search = String(input.search || '').trim();
  let items = (Array.isArray(input.items) ? input.items : []).map((entry) => buildPaintReferenceItem(entry));
  items = items.filter((item) => {
    if (search) {
      const hit = includes(item.name, search) || includes(item.prompt, search) || includes(item.character, search);
      if (!hit) return false;
    }
    return true;
  });
  const facets = {
    sources: facetCounts(items, 'source'),
    characters: facetCounts(items, 'character'),
  };
  items = items.filter((item) => {
    if (source && item.source !== source) return false;
    if (character && item.character !== character) return false;
    return true;
  });
  items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const pageSize = normalizePageSize(input.pageSize, 24);
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.round(Number(input.page) || 1)));
  const start = (page - 1) * pageSize;
  return {
    total: items.length,
    page,
    pageSize,
    pages,
    facets,
    items: items.slice(start, start + pageSize),
  };
}
