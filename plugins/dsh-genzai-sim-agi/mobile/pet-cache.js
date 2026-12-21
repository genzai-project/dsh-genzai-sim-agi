/**
 * @file mobile/pet-cache.js
 * @role P71-S11 手机「她的房间」角落里的她用的**素材缓存**（独立 IndexedDB 库，不碰聊天加密缓存 db.js）：
 *       键 = `${packId}@${version}/${entryId}`（pack id + 内容版本 + 条目 id）；只存已通过 sha256 校验的字节；
 *       有过期版本清理 / 容量上限（字节 + 条数，先进先出淘汰）；IndexedDB 不可用或出错时退回内存缓存，
 *       不让房间白屏、不影响在线播放。不存设备密钥/会话 token/快照正文。
 * @exports PET_CACHE_DB, PET_CACHE_DB_VERSION, PET_CACHE_STORE, PET_CACHE_MAX_BYTES, PET_CACHE_MAX_ENTRIES,
 *          petAssetCacheKey, createMemoryPetCacheBackend, createPetAssetCache
 * @deps 浏览器 IndexedDB（可选）；无第三方/无网络/无 crypto。
 * @note 清理/失败回退只影响本机素材缓存：重下即可，不影响配对/聊天/记录（见 docs/MOBILE-PET-OFFLINE.md）。
 */
import { EMOTION_IDS, FEELING_IDS, readMood, moodAvailable } from './playback-tempo.js';

export const PET_CACHE_DB = 'genzai-mobile-pet';
export const PET_CACHE_DB_VERSION = 1;
export const PET_CACHE_STORE = 'assets';
/**
 * P72-S7-tempo：只读数值心情（4 情绪 + 8 情感原值）的离线最近缓存。
 * 独立小库（不混进素材存储/统计/淘汰，不改素材库版本）；只存 4+8 个数字，不存标签/文本/正文/路径。
 */
export const PET_MOOD_DB = 'genzai-mobile-pet-mood';
export const PET_MOOD_STORE = 'meta';
export const PET_MOOD_KEY = 'tempo';
/**
 * P72-S7：旧帧包约 13MB（34 条）+ 动作图素材包（≤128 条、单条 ≤2MB、按需下载）。
 * 预算放到 96MB / 192 条（超过仍按最旧淘汰）：够放下 12 姿态的锚点/循环/核心边与 pro/flash/鲸鱼旧帧包。
 */
export const PET_CACHE_MAX_BYTES = 96 * 1024 * 1024;
/** 条目数上限（旧帧包 34 + 动作图 ≤128 + 余量）。 */
export const PET_CACHE_MAX_ENTRIES = 192;

/** 缓存键：pack id + 版本 + 条目 id；缺版本/条目 id 返回 ''（不缓存）。 */
export function petAssetCacheKey(packId, version, entryId) {
  const pack = String(packId || 'genzai-pet-assets').trim();
  const ver = String(version || '').trim();
  const id = String(entryId || '').trim();
  if (!pack || !ver || !id) return '';
  return `${pack}@${ver}/${id}`;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function validRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const bytes = toBytes(record.bytes);
  if (!bytes || bytes.length <= 0) return null;
  if (!record.key) return null;
  return {
    key: String(record.key),
    packId: String(record.packId || ''),
    version: String(record.version || ''),
    entryId: String(record.entryId || ''),
    mime: String(record.mime || 'application/octet-stream'),
    bytes,
    size: bytes.length,
    at: Number(record.at) || 0,
  };
}

/** 内存后端（测试 / IndexedDB 不可用时的回退；只在本页生命周期内有效）。 */
export function createMemoryPetCacheBackend() {
  const map = new Map();
  return {
    kind: 'memory',
    async get(key) { return map.get(String(key)) || null; },
    async put(record) { map.set(String(record.key), record); return true; },
    async delete(key) { map.delete(String(key)); return true; },
    async list() { return [...map.values()]; },
    async clear() { map.clear(); return true; },
  };
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    if (!request) { reject(new Error('IndexedDB 请求失败')); return; }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB 请求失败'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    if (!tx) { reject(new Error('IndexedDB 事务失败')); return; }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务被中止'));
  });
}

/** IndexedDB 后端（懒打开；打不开由外层回落内存）。 */
function createIndexedDbPetCacheBackend({ indexedDB, dbName }) {
  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(dbName, PET_CACHE_DB_VERSION);
      } catch (error) { reject(error); return; }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PET_CACHE_STORE)) {
          db.createObjectStore(PET_CACHE_STORE, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB 打不开'));
      request.onblocked = () => reject(new Error('IndexedDB 被占用'));
    });
    return dbPromise;
  }
  async function db() { return open(); }
  return {
    kind: 'indexeddb',
    async get(key) {
      const conn = await db();
      const tx = conn.transaction(PET_CACHE_STORE, 'readonly');
      const result = await requestResult(tx.objectStore(PET_CACHE_STORE).get(String(key)));
      return result || null;
    },
    async put(record) {
      const conn = await db();
      const tx = conn.transaction(PET_CACHE_STORE, 'readwrite');
      tx.objectStore(PET_CACHE_STORE).put(record);
      return txDone(tx);
    },
    async delete(key) {
      const conn = await db();
      const tx = conn.transaction(PET_CACHE_STORE, 'readwrite');
      tx.objectStore(PET_CACHE_STORE).delete(String(key));
      return txDone(tx);
    },
    async list() {
      const conn = await db();
      const tx = conn.transaction(PET_CACHE_STORE, 'readonly');
      const store = tx.objectStore(PET_CACHE_STORE);
      const out = [];
      await new Promise((resolve, reject) => {
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          if (!cursor.result) { resolve(true); return; }
          out.push(cursor.result.value);
          cursor.result.continue();
        };
        cursor.onerror = () => reject(cursor.error || new Error('IndexedDB 读取失败'));
      });
      return out;
    },
    async clear() {
      const conn = await db();
      const tx = conn.transaction(PET_CACHE_STORE, 'readwrite');
      tx.objectStore(PET_CACHE_STORE).clear();
      return txDone(tx);
    },
  };
}

/**
 * 素材缓存（只存字节 + mime + 版本信息；不存密钥/正文）。
 * @param {{backend?:object, indexedDB?:IDBFactory, dbName?:string, maxBytes?:number, maxEntries?:number}} [options]
 */
export function createPetAssetCache(options = {}) {
  const maxBytes = Math.max(1024, Math.round(Number(options.maxBytes) || PET_CACHE_MAX_BYTES));
  const maxEntries = Math.max(1, Math.round(Number(options.maxEntries) || PET_CACHE_MAX_ENTRIES));
  const dbName = String(options.dbName || PET_CACHE_DB);
  const memory = createMemoryPetCacheBackend();
  let backend = options.backend || null;
  if (!backend) {
    const idb = options.indexedDB !== undefined ? options.indexedDB : globalThis.indexedDB;
    if (idb && typeof idb.open === 'function') backend = createIndexedDbPetCacheBackend({ indexedDB: idb, dbName });
  }
  if (!backend) backend = memory;
  // P72-S8 修复：原来 usingMemory 在创建 IndexedDB 后端之前就按 !backend 定成 true，之后 call() 永远走内存回退，
  // 浏览器/真机上的 `createPetAssetCache()` 实际从不读/写 IndexedDB（跨页面/重启全丢，悬浮页也读不到主页面缓存）。
  // 现在按最终选中的后端判断；IndexedDB 打开/读写失败仍由 fallbackToMemory() 退回内存。
  let usingMemory = backend === memory;

  function fallbackToMemory() {
    if (usingMemory) return;
    usingMemory = true;
    backend = memory;
  }

  async function call(method, ...args) {
    try {
      if (!usingMemory) return await backend[method](...args);
    } catch {
      fallbackToMemory();
    }
    try { return await memory[method](...args); } catch { return null; }
  }

  async function listRecords() {
    const rows = await call('list');
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const record = validRecord(row);
      if (record) out.push(record);
    }
    return out;
  }

  /** 超过字节/条数上限时按 at 从旧到新淘汰（不动 keepKey 以外的顺序）。 */
  async function prune({ keepKey = '' } = {}) {
    const rows = await listRecords();
    if (!rows.length) return { removed: 0, entries: 0, bytes: 0 };
    rows.sort((a, b) => (a.at || 0) - (b.at || 0));
    let bytes = rows.reduce((sum, row) => sum + row.size, 0);
    let count = rows.length;
    let removed = 0;
    for (const row of rows) {
      if (bytes <= maxBytes && count <= maxEntries) break;
      if (row.key === keepKey) continue;
      const ok = await call('delete', row.key);
      if (ok === null) continue;
      bytes -= row.size;
      count -= 1;
      removed += 1;
    }
    return { removed, entries: count, bytes };
  }

  async function get(key) {
    const wanted = String(key || '');
    if (!wanted) return null;
    const row = await call('get', wanted);
    return validRecord(row);
  }

  /** 存一条已校验素材；超限或参数不对返回 false（不抛）。 */
  async function put(record) {
    const clean = validRecord(record || {});
    if (!clean || !clean.key) return false;
    if (clean.size > maxBytes) return false;
    const stored = await call('put', {
      key: clean.key, packId: clean.packId, version: clean.version, entryId: clean.entryId,
      mime: clean.mime, bytes: clean.bytes, size: clean.size,
      at: Number(record.at) || Date.now(),
    });
    if (stored === null) return false;
    await prune({ keepKey: clean.key });
    return true;
  }

  async function remove(key) {
    const wanted = String(key || '');
    if (!wanted) return false;
    return (await call('delete', wanted)) !== null;
  }

  /** 同一素材包只留当前版本（换版后清旧版；其它 pack 不动）。 */
  async function purgeOtherVersions(packId, version) {
    const pack = String(packId || '').trim();
    const keep = String(version || '').trim();
    if (!pack || !keep) return 0;
    const rows = await listRecords();
    let removed = 0;
    for (const row of rows) {
      if (row.packId !== pack || row.version === keep) continue;
      if ((await call('delete', row.key)) !== null) removed += 1;
    }
    return removed;
  }

  async function clear() {
    const ok = await call('clear');
    return ok !== null;
  }

  async function stats() {
    const rows = await listRecords();
    return { entries: rows.length, bytes: rows.reduce((sum, row) => sum + row.size, 0) };
  }

  return {
    get,
    put,
    remove,
    prune,
    purgeOtherVersions,
    clear,
    stats,
    key: petAssetCacheKey,
    backendKind: () => (usingMemory ? 'memory' : String(backend.kind || 'custom')),
  };
}

/**
 * 只读数值心情白名单：4 情绪（0–1000，缺省 300）+ 8 情感（−10..10，缺省 0）。
 * 输入可以是扁平数字、`{id:{value}}`、或 `{tempo:{emotions,feelings}}`；无任何有效数值 → null。
 * 输出是**全新纯数字对象**（不带 labels/文本/未知字段/引用），不会写回 inner-state/记忆。
 * @param {object|null} raw
 * @returns {{emotions:object, feelings:object}|null}
 */
export function sanitizeTempoMood(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let src = raw;
  if (!src.emotions && !src.feelings && src.tempo && typeof src.tempo === 'object') src = src.tempo;
  if (!src || typeof src !== 'object') return null;
  let ok = false;
  try { ok = moodAvailable(src); } catch { ok = false; }
  if (!ok) return null;
  let normalized = null;
  try { normalized = readMood(src); } catch { normalized = null; }
  if (!normalized) return null;
  const out = { emotions: {}, feelings: {} };
  for (const id of EMOTION_IDS) {
    const n = Number(normalized.emotions?.[id]);
    out.emotions[id] = Number.isFinite(n) ? Math.max(0, Math.min(1000, Math.round(n))) : 300;
  }
  for (const id of FEELING_IDS) {
    const n = Number(normalized.feelings?.[id]);
    out.feelings[id] = Number.isFinite(n) ? Math.max(-10, Math.min(10, Math.round(n))) : 0;
  }
  return out;
}

/**
 * 从 pet.status 快照只读提取 `inner.tempo`（也兼容 `petState.inner.tempo` / 直接 inner / 直接 tempo）。
 * 旧宿主没有该字段、值为 null、坏值或只有文本标签 → null（由播放计划按默认 300/0 处理）。
 */
export function tempoMoodFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const candidates = [
    snapshot.inner && snapshot.inner.tempo,
    snapshot.petState && snapshot.petState.inner && snapshot.petState.inner.tempo,
    snapshot.tempo,
    snapshot.inner,
    snapshot,
  ];
  for (const candidate of candidates) {
    const mood = sanitizeTempoMood(candidate);
    if (mood) return mood;
  }
  return null;
}

function createMoodMemoryBackend() {
  let record = null;
  return {
    kind: 'memory',
    async get() { return record ? { ...record, tempo: { emotions: { ...record.tempo.emotions }, feelings: { ...record.tempo.feelings } } } : null; },
    async put(row) { record = row; return true; },
    async delete() { record = null; return true; },
  };
}

function createMoodIndexedDbBackend({ indexedDB, dbName }) {
  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(dbName, 1); } catch (error) { reject(error); return; }
      req.onupgradeneeded = () => {
        try { if (!req.result.objectStoreNames.contains(PET_MOOD_STORE)) req.result.createObjectStore(PET_MOOD_STORE, { keyPath: 'key' }); } catch {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
      req.onblocked = () => reject(req.error || new Error('IndexedDB 被其它页面占用'));
    });
    return dbPromise;
  }
  async function tx(mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let t;
      try { t = db.transaction(PET_MOOD_STORE, mode); } catch (error) { reject(error); return; }
      let result = null;
      run(t.objectStore(PET_MOOD_STORE), (value) => { result = value; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error || new Error('IndexedDB 事务失败'));
      t.onabort = () => reject(t.error || new Error('IndexedDB 事务中止'));
    });
  }
  return {
    kind: 'indexeddb',
    async get(key) {
      return tx('readonly', (store, done) => {
        const req = store.get(String(key));
        req.onsuccess = () => done(req.result || null);
        req.onerror = () => done(null);
      });
    },
    async put(row) {
      await tx('readwrite', (store) => { store.put(row); });
      return true;
    },
    async delete(key) {
      await tx('readwrite', (store) => { store.delete(String(key)); });
      return true;
    },
  };
}

/**
 * 最近的只读数值心情缓存（只存 4+8 数字；不存标签/正文/路径/会话；不写 inner-state）。
 * 独立 IndexedDB 库；不可用/出错回退本页内存（断线/恢复不崩；无缓存 → null → 默认 300/0）。
 * @param {{backend?:object, indexedDB?:IDBFactory, dbName?:string}} [options]
 */
export function createPetMoodCache(options = {}) {
  const dbName = String(options.dbName || PET_MOOD_DB);
  const memory = createMoodMemoryBackend();
  let backend = options.backend && typeof options.backend === 'object' ? options.backend : null;
  if (!backend) {
    const idb = options.indexedDB !== undefined ? options.indexedDB : globalThis.indexedDB;
    if (idb && typeof idb.open === 'function') backend = createMoodIndexedDbBackend({ indexedDB: idb, dbName });
  }
  if (!backend) backend = memory;
  let usingMemory = backend === memory;

  function fallback() {
    if (usingMemory) return;
    usingMemory = true;
    backend = memory;
  }

  async function call(method, ...args) {
    try {
      if (!usingMemory && typeof backend[method] === 'function') return await backend[method](...args);
    } catch { fallback(); }
    try { return await memory[method](...args); } catch { return null; }
  }

  async function load() {
    const row = await call('get', PET_MOOD_KEY);
    if (!row || typeof row !== 'object') return null;
    return sanitizeTempoMood(row.tempo);
  }

  async function save(raw) {
    const mood = sanitizeTempoMood(raw);
    if (!mood) return false;
    const row = { key: PET_MOOD_KEY, tempo: mood };
    const stored = await call('put', row);
    return stored !== null && stored !== false;
  }

  async function clear() {
    const ok = await call('delete', PET_MOOD_KEY);
    return ok !== null && ok !== false;
  }

  return {
    load, save, clear,
    backendKind: () => (usingMemory ? 'memory' : String(backend.kind || 'custom')),
  };
}

export default {
  PET_CACHE_DB,
  PET_CACHE_DB_VERSION,
  PET_CACHE_STORE,
  PET_MOOD_DB,
  PET_MOOD_STORE,
  PET_MOOD_KEY,
  PET_CACHE_MAX_BYTES,
  PET_CACHE_MAX_ENTRIES,
  petAssetCacheKey,
  createMemoryPetCacheBackend,
  createPetAssetCache,
  sanitizeTempoMood,
  tempoMoodFromSnapshot,
  createPetMoodCache,
};
