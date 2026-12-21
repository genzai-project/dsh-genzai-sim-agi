/**
 * @file mobile/db.js
 * @role P59-R6 手机 PWA 本地存储 v2：设备钥匙 + 加密消息 + 加密缩略图/头像 + 名册/游标 meta。
 * @exports DB_NAME, DB_VERSION, MESSAGE_LIMIT_PER_CHARACTER, MEDIA_LIMIT_PER_CHARACTER,
 *          GROUP_MESSAGE_LIMIT_PER_ROOM,
 *          DEFAULT_KEY_SALT, isSupported, configureCacheCrypto, loadDevice, saveDevice, deleteAll,
 *          loadSettings, saveSettings, loadMeta, saveMeta, loadMessages, saveMessage, saveMessages,
 *          pruneCharacter, loadMedia, saveMedia, deleteMedia, clearMessages, clearCharacter, clearRoom,
 *          countMessages, countMedia, getCacheStatus, migrateLegacy, resetForTests
 * @deps 浏览器 IndexedDB；加密由 app.js 通过 configureCacheCrypto() 注入
 *       （浏览器模块 `/m/shared/cache-crypto.js`，测试用 `src/mobile/cache-crypto.js`）。
 * @note 明文只留 `id/characterId/role/at/order`（排序与去重要用）；正文/思考/图片字节一律加密。
 *       每条消息随机 24B nonce；AAD 固定 `genzai-cache`；密文形状 `{v:1,nonce,ct}`（base64url）。
 *       P59-R17：群消息也进 messages（`kind:'group'`、`characterId=<roomId>`），每房上限 300；
 *       群房间与私聊用不同的 characterId 命名空间（room-* vs char-*），`clearCharacter` 不会碰群。
 *       设备 Ed25519 seed 只进 `device` store；外观设置只进 `settings` store。
 *       **没有设备钥匙时不写任何明文**：旧 v1 明文记录只读回退，迁移等钥匙回来了再做。
 *       `clear` 只清单个角色的消息/媒体；退出配对 `deleteAll()` 清干净。
 * @ai 改这里前：① 不要给 seed 加日志/导出；② 不要在缺钥匙时把明文写回；
 *     ③ 上限（每角色 1000 条 / 50 张）在写入后立即淘汰；④ 迁移失败**不删旧库**；
 *     ⑤ 坏记录 safeOpen 返回 null 就跳过，不能让整库加载失败。
 */

const DB_NAME = 'genzai-mobile';
const DB_VERSION = 2;
const STORE_DEVICE = 'device';
const STORE_MESSAGES = 'messages';
const STORE_MEDIA = 'media';
const STORE_META = 'meta';
const STORE_SETTINGS = 'settings';
const DEVICE_KEY = 'current';
const SETTINGS_KEY = 'settings';

/** 每个角色最多缓存多少条文字消息。 */
export const MESSAGE_LIMIT_PER_CHARACTER = 1000;
/** 每个群房间最多缓存多少条群消息（P59-R17：群记录比私聊轻，300 条足够翻）。 */
export const GROUP_MESSAGE_LIMIT_PER_ROOM = 300;
/** 每个角色最多缓存多少张缩略图（头像不计入，单独保留）。 */
export const MEDIA_LIMIT_PER_CHARACTER = 50;
/** v1 全局上限（迁移时只读回退用，不再作为写上限）。 */
export const LEGACY_MESSAGE_LIMIT = 400;
/** 默认缓存盐；meta.keySalt 缺省时用它（固定盐避免“盐丢了永远解不开”）。 */
export const DEFAULT_KEY_SALT = 'genzai-mobile-cache-salt-v1';
/** 会被加密的正文/思考/图片元数据字段；其余字段不进 payload。 */
const PAYLOAD_FIELDS = Object.freeze([
  'text', 'thinking', 'thinkingMs', 'asThought', 'source', 'deviceId', 'clientId', 'image',
  // P59-R17：群消息用 characterId=<roomId> 隔离；kind='group' 与私聊区分，群页渲染要发言者名字。
  'kind', 'roomId', 'name', 'replyTo',
]);

export { DB_NAME, DB_VERSION };

let dbPromise = null;
let cacheCrypto = null;
let cachedKey = null;
let cachedKeyDeviceId = '';
let keySaltEnsured = false;
let orderSeq = 0;

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    if (!request) { reject(new Error('本地存储请求失败')); return; }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本地存储请求失败'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('本地存储写入失败'));
    tx.onabort = () => reject(tx.error || new Error('本地存储写入被取消'));
  });
}

function cacheError(code = 'MOBILE_CACHE_KEY_MISSING', extra = {}) {
  const error = new Error(extra.error || '本地缓存钥匙不可用');
  error.code = code;
  error.error = String(extra.error || '本地缓存钥匙不可用');
  error.hint = String(extra.hint || '重新配对这台手机后再看缓存');
  return error;
}

function safeId(value, max = 128) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

function normalizeModel(mime) {
  const value = String(mime || '').trim().toLowerCase();
  return value.length <= 80 ? value : '';
}

function nextOrder(record) {
  const explicit = Number(record?.order);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const at = Date.parse(String(record?.at || ''));
  const base = Number.isFinite(at) && at > 0 ? at : Date.now();
  orderSeq = (orderSeq + 1) % 1000;
  return base + orderSeq / 1000;
}

function rowOrder(row) {
  const value = Number(row?.order);
  if (Number.isFinite(value)) return value;
  const at = Date.parse(String(row?.at || ''));
  return Number.isFinite(at) ? at : 0;
}

function compareRows(a, b) {
  const diff = rowOrder(a) - rowOrder(b);
  if (diff !== 0) return diff;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function mediaKeyOf({ key, characterId, messageId, kind } = {}) {
  const direct = safeId(key, 200);
  if (direct) return direct;
  const chId = safeId(characterId, 80);
  if (!chId) return '';
  if (String(kind || '') === 'avatar') return `avatar:${chId}`;
  const msgId = safeId(messageId, 128);
  return msgId ? `${chId}:${msgId}` : '';
}

function payloadOf(record) {
  const payload = {};
  for (const field of PAYLOAD_FIELDS) {
    if (record?.[field] !== undefined) payload[field] = record[field];
  }
  // 图片元数据只留白名单字段（path/base64 一律不落盘）。
  if (payload.image && typeof payload.image === 'object') {
    const image = payload.image;
    payload.image = {
      id: safeId(image.id, 64),
      mime: normalizeModel(image.mime),
      bytes: Math.max(0, Math.round(Number(image.bytes) || 0)),
    };
    if (!payload.image.id) delete payload.image;
  }
  return payload;
}

async function withTransaction(names, mode, task) {
  const db = await openDb();
  const tx = db.transaction(names, mode);
  const done = transactionDone(tx);
  const result = await task(tx);
  await done;
  return result;
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('这个浏览器不能保存设备钥匙')); return; }
    let request;
    try { request = globalThis.indexedDB.open(DB_NAME, DB_VERSION); } catch { reject(new Error('打开本地存储失败')); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_DEVICE)) db.createObjectStore(STORE_DEVICE);
      if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
        const store = db.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
        store.createIndex('characterId', 'characterId', { unique: false });
        store.createIndex('order', 'order', { unique: false });
      } else if (request.transaction) {
        const store = request.transaction.objectStore(STORE_MESSAGES);
        if (!store.indexNames.contains('characterId')) store.createIndex('characterId', 'characterId', { unique: false });
        if (!store.indexNames.contains('order')) store.createIndex('order', 'order', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        const store = db.createObjectStore(STORE_MEDIA, { keyPath: 'key' });
        store.createIndex('characterId', 'characterId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      copyLegacySettings(db).then(() => resolve(db), () => resolve(db));
    };
    request.onerror = () => reject(request.error || new Error('打开本地存储失败'));
    request.onblocked = () => reject(new Error('本地存储被另一个页面占用'));
  }).catch((error) => { dbPromise = null; throw error; });
  return dbPromise;
}

/** v1 把外观设置放在 meta 的 'settings' 行；v2 起独立 store，打开时懒复制一次。 */
async function copyLegacySettings(db) {
  let existing = null;
  try {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    existing = await requestPromise(tx.objectStore(STORE_SETTINGS).get(SETTINGS_KEY));
  } catch { return; }
  if (existing && existing.value && typeof existing.value === 'object') return;
  let legacy = null;
  try {
    const tx = db.transaction(STORE_META, 'readonly');
    legacy = await requestPromise(tx.objectStore(STORE_META).get(SETTINGS_KEY));
  } catch { return; }
  if (!legacy || !legacy.value || typeof legacy.value !== 'object') return;
  try {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE_SETTINGS).put({ key: SETTINGS_KEY, value: { ...legacy.value } });
    await done;
  } catch { /* 设置复制失败不挡启动 */ }
}

/**
 * 注入加密模块（浏览器 app.js 启动时调用；测试也用它）。
 * @param {{deriveCacheKey:Function, sealJson:Function, sealBytes:Function, safeOpenJson:Function, safeOpenBytes:Function}} mod
 */
export function configureCacheCrypto(mod) {
  if (!mod || typeof mod.deriveCacheKey !== 'function' || typeof mod.sealJson !== 'function'
    || typeof mod.sealBytes !== 'function' || typeof mod.safeOpenJson !== 'function'
    || typeof mod.safeOpenBytes !== 'function') {
    throw new TypeError('configureCacheCrypto 缺少加密函数');
  }
  cacheCrypto = mod;
  cachedKey = null;
  cachedKeyDeviceId = '';
  keySaltEnsured = false;
}

export function isSupported() {
  return Boolean(globalThis.indexedDB);
}

export async function loadDevice() {
  const db = await openDb();
  const tx = db.transaction(STORE_DEVICE, 'readonly');
  const value = await requestPromise(tx.objectStore(STORE_DEVICE).get(DEVICE_KEY));
  return value && typeof value === 'object' ? value : null;
}

export async function saveDevice(device) {
  const db = await openDb();
  const tx = db.transaction(STORE_DEVICE, 'readwrite');
  tx.objectStore(STORE_DEVICE).put(device, DEVICE_KEY);
  await transactionDone(tx);
  cachedKey = null;
  cachedKeyDeviceId = '';
  return true;
}

export async function deleteAll() {
  const db = await openDb();
  const tx = db.transaction([STORE_DEVICE, STORE_MESSAGES, STORE_MEDIA, STORE_META, STORE_SETTINGS], 'readwrite');
  tx.objectStore(STORE_DEVICE).clear();
  tx.objectStore(STORE_MESSAGES).clear();
  tx.objectStore(STORE_MEDIA).clear();
  tx.objectStore(STORE_META).clear();
  tx.objectStore(STORE_SETTINGS).clear();
  await transactionDone(tx);
  cachedKey = null;
  cachedKeyDeviceId = '';
  keySaltEnsured = false;
  return true;
}

// ── 钥匙 ─────────────────────────────────────────────────────────────────

function deviceSeedOf(device) {
  const seed = bytesOf(device?.seed);
  return seed && seed.length === 32 ? seed : null;
}

async function loadKeySalt() {
  if (!keySaltEnsured) {
    const saved = await loadMeta('keySalt');
    if (!safeId(saved, 120)) { try { await saveMeta('keySalt', DEFAULT_KEY_SALT); } catch {} }
    keySaltEnsured = true;
    return safeId(saved, 120) || DEFAULT_KEY_SALT;
  }
  const saved = await loadMeta('keySalt');
  return safeId(saved, 120) || DEFAULT_KEY_SALT;
}

/** 设备 seed → 缓存钥匙；缺设备/缺 seed/未注入加密模块时抛 MOBILE_CACHE_KEY_MISSING。 */
async function getCacheKey() {
  if (!cacheCrypto) throw cacheError();
  const device = await loadDevice();
  const seed = deviceSeedOf(device);
  if (!seed || !device?.deviceId) throw cacheError();
  const deviceId = String(device.deviceId);
  if (cachedKey && cachedKeyDeviceId === deviceId) return cachedKey;
  const salt = await loadKeySalt();
  cachedKey = cacheCrypto.deriveCacheKey(seed, salt);
  cachedKeyDeviceId = deviceId;
  return cachedKey;
}

async function tryCacheKey() {
  try { return { ok: true, key: await getCacheKey() }; }
  catch (error) { return { ok: false, code: String(error?.code || 'MOBILE_CACHE_KEY_MISSING') }; }
}

// ── meta（按 key）────────────────────────────────────────────────────────

export async function loadMeta(key) {
  const wanted = safeId(key, 80);
  if (!wanted) return null;
  const db = await openDb();
  const tx = db.transaction(STORE_META, 'readonly');
  const row = await requestPromise(tx.objectStore(STORE_META).get(wanted));
  return row && typeof row === 'object' && row.value !== undefined ? row.value : null;
}

export async function saveMeta(key, value) {
  const wanted = safeId(key, 80);
  if (!wanted) return false;
  const db = await openDb();
  const tx = db.transaction(STORE_META, 'readwrite');
  tx.objectStore(STORE_META).put({ key: wanted, value });
  await transactionDone(tx);
  return true;
}

/**
 * 敏感 meta（名册里的签名、最后一句）也要加密：值封成 `{sealed:{v,nonce,ct}}`。
 * 没有钥匙时返回 null（页面当作没缓存），绝不写明文。
 */
export async function saveMetaEncrypted(key, value) {
  const wanted = safeId(key, 80);
  if (!wanted) return false;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return false;
  const sealed = cacheCrypto.sealJson(keyResult.key, value);
  return saveMeta(wanted, { sealed });
}

export async function loadMetaEncrypted(key) {
  const wanted = safeId(key, 80);
  if (!wanted) return null;
  const row = await loadMeta(wanted);
  if (!row || typeof row !== 'object' || !row.sealed) return null;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return null;
  return cacheCrypto.safeOpenJson(keyResult.key, row.sealed);
}

// ── 消息 ─────────────────────────────────────────────────────────────────

function rowToRecord(row, key) {
  if (!row || typeof row !== 'object') return null;
  const id = safeId(row.id, 128);
  const characterId = safeId(row.characterId, 80);
  if (!id || !characterId) return null;
  const base = {
    id,
    characterId,
    role: row.role === 'owner' ? 'owner' : 'assistant',
    at: String(row.at || ''),
    order: rowOrder(row),
  };
  if (row.v === 2 && row.payload) {
    const payload = cacheCrypto.safeOpenJson(key, row.payload);
    if (!payload || typeof payload !== 'object') return null;
    return { ...payload, ...base };
  }
  // v1 明文（还没迁移/没有钥匙）：只读回退，原样返回。
  const record = { ...row };
  delete record.payload;
  delete record.v;
  return { ...record, ...base };
}

function legacyRowToRecord(row) {
  const id = safeId(row?.id, 128);
  if (!id) return null;
  return {
    ...row,
    id,
    characterId: safeId(row.characterId, 80),
    role: row.role === 'owner' ? 'owner' : 'assistant',
    at: String(row.at || ''),
    order: rowOrder(row),
  };
}

function groupLimitOf(record) {
  return record && record.kind === 'group' ? GROUP_MESSAGE_LIMIT_PER_ROOM : MESSAGE_LIMIT_PER_CHARACTER;
}

/**
 * 读某角色（或某个群房间）的消息（按 order 升序，最多 limit 条）。
 * 群消息用 `characterId=<roomId>`；传 `kind` 时只回这一类（v1 旧记录视为私聊）。
 * @param {{characterId:string, limit?:number, kind?:'private'|'group'}} options
 * @returns {Promise<object[]>}
 */
export async function loadMessages({ characterId = '', limit = MESSAGE_LIMIT_PER_CHARACTER, kind = '' } = {}) {
  const chId = safeId(characterId, 80);
  if (!chId) return [];
  const wantedKind = kind === 'group' || kind === 'private' ? kind : '';
  const max = Math.max(1, Math.trunc(Number(limit) || MESSAGE_LIMIT_PER_CHARACTER));
  const keyResult = await tryCacheKey();
  const db = await openDb();
  const tx = db.transaction(STORE_MESSAGES, 'readonly');
  const index = tx.objectStore(STORE_MESSAGES).index('characterId');
  const rows = await requestPromise(index.getAll(chId));
  rows.sort(compareRows);
  const out = [];
  for (const row of rows) {
    if (!keyResult.ok && row.v === 2) continue; // 没有钥匙：加密记录跳过，明文旧记录照看
    const record = keyResult.ok
      ? rowToRecord(row, keyResult.key)
      : legacyRowToRecord(row);
    if (!record) continue;
    if (wantedKind && String(record.kind || 'private') !== wantedKind) continue;
    out.push(record);
  }
  return out.slice(Math.max(0, out.length - max));
}

async function putMessageRows(rows) {
  if (!rows.length) return;
  await withTransaction(STORE_MESSAGES, 'readwrite', async (tx) => {
    const store = tx.objectStore(STORE_MESSAGES);
    for (const row of rows) store.put(row);
  });
}

/**
 * 写一条消息（幂等：同 id 覆盖）。没有 characterId 直接拒绝（不写无法归属的记录）。
 * @returns {Promise<boolean>}
 */
export async function saveMessage(record) {
  if (!record || !safeId(record.id, 128)) return false;
  const characterId = safeId(record.characterId, 80);
  if (!characterId) return false;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return false;
  const row = {
    id: safeId(record.id, 128),
    characterId,
    role: record.role === 'owner' ? 'owner' : 'assistant',
    at: String(record.at || ''),
    order: nextOrder(record),
    v: 2,
    payload: cacheCrypto.sealJson(keyResult.key, payloadOf(record)),
  };
  try {
    await putMessageRows([row]);
    await pruneCharacter(characterId, { maxMessages: groupLimitOf(record) });
    return true;
  } catch {
    return false;
  }
}

/**
 * P65-R7：只删本机缓存的这一条消息（长按菜单「删除（只删本机）」）。
 * 不碰电脑上的 console-log/群消息，也不动收藏以外的东西。
 * @param {string} id 消息 id（服务端记录 id 或 local: 占位）
 * @returns {Promise<boolean>}
 */
export async function deleteMessage(id) {
  const wanted = safeId(id, 128);
  if (!wanted) return false;
  try {
    await withTransaction(STORE_MESSAGES, 'readwrite', async (tx) => {
      tx.objectStore(STORE_MESSAGES).delete(wanted);
    });
    return true;
  } catch {
    return false;
  }
}

/** 批量写（同一事务）；返回成功入队的条数（非法/无角色跳过）。 */
export async function saveMessages(records) {
  const list = Array.isArray(records) ? records : [];
  if (!list.length) return 0;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return 0;
  const rows = [];
  const limits = new Map();
  for (const record of list) {
    const id = safeId(record?.id, 128);
    const characterId = safeId(record?.characterId, 80);
    if (!id || !characterId) continue;
    rows.push({
      id,
      characterId,
      role: record.role === 'owner' ? 'owner' : 'assistant',
      at: String(record.at || ''),
      order: nextOrder(record),
      v: 2,
      payload: cacheCrypto.sealJson(keyResult.key, payloadOf(record)),
    });
    limits.set(characterId, Math.max(limits.get(characterId) || 0, groupLimitOf(record)));
  }
  if (!rows.length) return 0;
  try {
    await putMessageRows(rows);
    for (const [characterId, maxMessages] of limits) {
      await pruneCharacter(characterId, { maxMessages });
    }
    return rows.length;
  } catch {
    return 0;
  }
}

/**
 * 淘汰某角色超限的记录：消息按 order 最旧、媒体（消息图）按 at 最旧；头像不计入。
 * @param {string} characterId
 * @param {{maxMessages?:number, maxMedia?:number}} [options]
 */
export async function pruneCharacter(characterId, {
  maxMessages = MESSAGE_LIMIT_PER_CHARACTER, maxMedia = MEDIA_LIMIT_PER_CHARACTER,
} = {}) {
  const chId = safeId(characterId, 80);
  if (!chId) return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED', error: '缺少角色编号', hint: '' };
  const msgMax = Math.max(0, Math.trunc(Number(maxMessages) || 0));
  const mediaMax = Math.max(0, Math.trunc(Number(maxMedia) || 0));
  let deletedMessages = 0;
  let deletedMedia = 0;
  const db = await openDb();
  const tx = db.transaction([STORE_MESSAGES, STORE_MEDIA], 'readwrite');
  const done = transactionDone(tx);
  const msgStore = tx.objectStore(STORE_MESSAGES);
  const mediaStore = tx.objectStore(STORE_MEDIA);
  const rows = await requestPromise(msgStore.index('characterId').getAll(chId));
  if (rows.length > msgMax) {
    rows.sort(compareRows);
    for (const row of rows.slice(0, rows.length - msgMax)) {
      msgStore.delete(row.id);
      deletedMessages += 1;
    }
  }
  const mediaRows = await requestPromise(mediaStore.index('characterId').getAll(chId));
  const messages = mediaRows.filter((row) => row.kind !== 'avatar');
  if (messages.length > mediaMax) {
    messages.sort((a, b) => {
      const diff = (Number(a.at) || 0) - (Number(b.at) || 0);
      if (diff !== 0) return diff;
      return String(a.key || '').localeCompare(String(b.key || ''));
    });
    for (const row of messages.slice(0, messages.length - mediaMax)) {
      mediaStore.delete(row.key);
      deletedMedia += 1;
    }
  }
  await done;
  return { ok: true, characterId: chId, deletedMessages, deletedMedia };
}

/** 清空所有消息（保留头像与设备钥匙/名册）；「我的 → 清空消息缓存」用。 */
export async function clearMessages() {
  const db = await openDb();
  const tx = db.transaction([STORE_MESSAGES, STORE_MEDIA], 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore(STORE_MESSAGES).clear();
  const mediaStore = tx.objectStore(STORE_MEDIA);
  const rows = await requestPromise(mediaStore.getAll());
  for (const row of rows) {
    if (row && row.kind !== 'avatar') mediaStore.delete(row.key);
  }
  await done;
  return true;
}

/** 只清单个角色：消息 + 媒体（含头像）+ 名册/游标/lastMessages 里这一行。 */
export async function clearCharacter(characterId) {
  const chId = safeId(characterId, 80);
  if (!chId) return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED', error: '缺少角色编号', hint: '' };
  const db = await openDb();
  const tx = db.transaction([STORE_MESSAGES, STORE_MEDIA], 'readwrite');
  const done = transactionDone(tx);
  const msgStore = tx.objectStore(STORE_MESSAGES);
  const mediaStore = tx.objectStore(STORE_MEDIA);
  const msgKeys = await requestPromise(msgStore.index('characterId').getAllKeys(chId));
  for (const key of msgKeys) msgStore.delete(key);
  const mediaKeys = await requestPromise(mediaStore.index('characterId').getAllKeys(chId));
  for (const key of mediaKeys) mediaStore.delete(key);
  await done;
  // 名册/游标/lastMessages 都是普通 meta 值，逐项剔除这一个角色。
  // 名册与最后一句是加密 meta（P59-R6），游标是明文 id。
  for (const metaKey of ['roster', 'cursors', 'lastMessages']) {
    try {
      const sealedMeta = metaKey === 'roster' || metaKey === 'lastMessages';
      const value = sealedMeta ? await loadMetaEncrypted(metaKey) : await loadMeta(metaKey);
      if (!value || typeof value !== 'object') continue;
      if (Array.isArray(value)) {
        const next = value.filter((row) => String(row?.id ?? row?.characterId ?? '') !== chId);
        if (sealedMeta) await saveMetaEncrypted(metaKey, next);
        else await saveMeta(metaKey, next);
      } else if (Object.prototype.hasOwnProperty.call(value, chId)) {
        const next = { ...value };
        delete next[chId];
        if (sealedMeta) await saveMetaEncrypted(metaKey, next);
        else await saveMeta(metaKey, next);
      }
    } catch { /* meta 清理失败不挡主流程 */ }
  }
  return { ok: true, characterId: chId, deletedMessages: msgKeys.length, deletedMedia: mediaKeys.length };
}

/**
 * P59-R17：只清一个群房间的缓存（消息 + 该房的群元数据）。私聊记录/角色名册不动。
 * 群消息的 characterId 就是 roomId，与私聊的 characterId 不是同一命名空间。
 * @param {string} roomId
 */
export async function clearRoom(roomId) {
  const id = safeId(roomId, 80);
  if (!id) return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED', error: '缺少群编号', hint: '' };
  const db = await openDb();
  const tx = db.transaction([STORE_MESSAGES, STORE_MEDIA], 'readwrite');
  const done = transactionDone(tx);
  const msgStore = tx.objectStore(STORE_MESSAGES);
  const mediaStore = tx.objectStore(STORE_MEDIA);
  const msgKeys = await requestPromise(msgStore.index('characterId').getAllKeys(id));
  for (const key of msgKeys) msgStore.delete(key);
  const mediaKeys = await requestPromise(mediaStore.index('characterId').getAllKeys(id));
  for (const key of mediaKeys) mediaStore.delete(key);
  await done;
  // 群元数据是独立键：groupRooms / groupLastMessages / groupLastSeen / groupCursors。
  for (const metaKey of ['groupLastMessages', 'groupLastSeen', 'groupCursors']) {
    try {
      const value = await loadMeta(metaKey);
      if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, id)) continue;
      const next = { ...value };
      delete next[id];
      await saveMeta(metaKey, next);
    } catch { /* meta 清理失败不挡主流程 */ }
  }
  try {
    const rooms = await loadMetaEncrypted('groupRooms');
    if (Array.isArray(rooms)) {
      const next = rooms.filter((row) => String(row?.id ?? '') !== id);
      if (next.length !== rooms.length) await saveMetaEncrypted('groupRooms', next);
    }
  } catch { /* 同上 */ }
  return { ok: true, roomId: id, deletedMessages: msgKeys.length, deletedMedia: mediaKeys.length };
}

export async function countMessages(characterId) {
  const chId = safeId(characterId, 80);
  if (!chId) return 0;
  const db = await openDb();
  const tx = db.transaction(STORE_MESSAGES, 'readonly');
  return Math.max(0, Number(await requestPromise(tx.objectStore(STORE_MESSAGES).index('characterId').count(chId))) || 0);
}

export async function countMedia(characterId) {
  const chId = safeId(characterId, 80);
  if (!chId) return 0;
  const db = await openDb();
  const tx = db.transaction(STORE_MEDIA, 'readonly');
  return Math.max(0, Number(await requestPromise(tx.objectStore(STORE_MEDIA).index('characterId').count(chId))) || 0);
}

// ── 媒体（缩略图 / 头像）──────────────────────────────────────────────────

/**
 * 存一张加密小图。
 * @param {{key?:string, characterId:string, messageId?:string, kind?:'message'|'avatar',
 *   mime:string, bytes?:Uint8Array|ArrayBuffer, data?:Uint8Array|ArrayBuffer, at?:number}} media
 * @returns {Promise<boolean>}
 */
export async function saveMedia(media) {
  const chId = safeId(media?.characterId, 80);
  const kind = media?.kind === 'avatar' ? 'avatar' : 'message';
  const key = mediaKeyOf({
    key: media?.key, characterId: chId, messageId: media?.messageId, kind,
  });
  if (!chId || !key) return false;
  const bytes = bytesOf(media?.bytes ?? media?.data);
  if (!bytes || !bytes.length) return false;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return false;
  const row = {
    key,
    characterId: chId,
    kind,
    mime: normalizeModel(media?.mime) || 'application/octet-stream',
    bytes: bytes.length,
    at: Number.isFinite(Number(media?.at)) && Number(media.at) > 0 ? Number(media.at) : Date.now(),
    sealed: cacheCrypto.sealBytes(keyResult.key, bytes),
  };
  try {
    await withTransaction(STORE_MEDIA, 'readwrite', async (tx) => {
      tx.objectStore(STORE_MEDIA).put(row);
    });
    if (kind !== 'avatar') await pruneCharacter(chId, { maxMedia: MEDIA_LIMIT_PER_CHARACTER });
    return true;
  } catch {
    return false;
  }
}

/** 读一张加密小图；没有/坏记录返回 null（页面显示占位，不裂图）。 */
export async function loadMedia(key) {
  const wanted = safeId(key, 200);
  if (!wanted) return null;
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) return null;
  const db = await openDb();
  const tx = db.transaction(STORE_MEDIA, 'readonly');
  const row = await requestPromise(tx.objectStore(STORE_MEDIA).get(wanted));
  if (!row || typeof row !== 'object' || !row.sealed) return null;
  const data = cacheCrypto.safeOpenBytes(keyResult.key, row.sealed);
  if (!data) return null;
  return {
    key: row.key,
    characterId: safeId(row.characterId, 80),
    kind: row.kind === 'avatar' ? 'avatar' : 'message',
    mime: normalizeModel(row.mime) || 'application/octet-stream',
    bytes: data.length,
    at: Number(row.at) || 0,
    data,
  };
}

export async function deleteMedia(key) {
  const wanted = safeId(key, 200);
  if (!wanted) return false;
  const db = await openDb();
  const tx = db.transaction(STORE_MEDIA, 'readwrite');
  tx.objectStore(STORE_MEDIA).delete(wanted);
  await transactionDone(tx);
  return true;
}

// ── 迁移 v1 → v2 ─────────────────────────────────────────────────────────

async function fallbackCharacterId(explicit, rows) {
  const wanted = safeId(explicit, 80);
  if (wanted) return wanted;
  const saved = await loadMeta('legacyCharacterId');
  const legacy = safeId(saved, 80);
  if (legacy) return legacy;
  const roster = await loadMeta('roster');
  if (Array.isArray(roster)) {
    const first = roster.find((row) => row?.enabled === true) || roster[0];
    if (safeId(first?.id, 80)) return safeId(first.id, 80);
  }
  for (const row of rows) {
    const hit = safeId(row?.characterId, 80);
    if (hit) return hit;
  }
  return '';
}

/**
 * 把 v1 明文消息逐条加密写回（同 id 覆盖），缺 characterId 的归 `characterId` 参数
 * （或 meta.legacyCharacterId / 名册第一个）；**任何失败都不删旧记录**。
 * 可重复调用：已迁过的（v:2）会跳过。
 *
 * @param {{characterId?:string, now?:number}} [options]
 * @returns {Promise<{ok:boolean, code?:string, error?:string, hint?:string, migrated:number,
 *   failed:number, kept:boolean, legacyCharacterId:string}>}
 */
export async function migrateLegacy({ characterId = '', now = Date.now() } = {}) {
  const db = await openDb();
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let rows = [];
  try {
    const tx = db.transaction(STORE_MESSAGES, 'readonly');
    rows = await requestPromise(tx.objectStore(STORE_MESSAGES).getAll());
  } catch {
    return { ok: false, code: 'MOBILE_CACHE_MIGRATE', error: '读不到旧缓存', hint: '旧记录仍然保留', migrated: 0, failed: 0, kept: true, legacyCharacterId: '' };
  }
  const legacy = rows.filter((row) => row && !(row.v === 2 && row.payload));
  if (!legacy.length) {
    try { await saveMeta('cacheVersion', 2); } catch {}
    return { ok: true, migrated: 0, failed: 0, kept: false, legacyCharacterId: safeId(characterId, 80) };
  }
  const keyResult = await tryCacheKey();
  if (!keyResult.ok) {
    try {
      await saveMeta('migration', { ok: false, code: 'MOBILE_CACHE_KEY_MISSING', at: ts, migrated: 0, failed: legacy.length });
    } catch {}
    return {
      ok: false, code: 'MOBILE_CACHE_KEY_MISSING',
      error: '本机缓存钥匙不可用，旧记录先按只读保留',
      hint: '重新配对这台手机后会自动迁移；旧记录不会被删',
      migrated: 0, failed: legacy.length, kept: true, legacyCharacterId: '',
    };
  }
  const fallback = await fallbackCharacterId(characterId, legacy);
  let migrated = 0;
  let failed = 0;
  let usedFallback = '';
  const writeTx = db.transaction(STORE_MESSAGES, 'readwrite');
  const done = transactionDone(writeTx);
  const store = writeTx.objectStore(STORE_MESSAGES);
  for (const row of legacy) {
    try {
      const source = legacyRowToRecord(row);
      if (!source.id) { failed += 1; continue; }
      const chId = safeId(row.characterId, 80) || fallback;
      if (!chId) { failed += 1; continue; }
      if (!safeId(row.characterId, 80)) usedFallback = fallback;
      const sealed = cacheCrypto.sealJson(keyResult.key, payloadOf(source));
      store.put({
        id: source.id,
        characterId: chId,
        role: source.role,
        at: source.at,
        order: nextOrder(source),
        v: 2,
        payload: sealed,
      });
      migrated += 1;
    } catch {
      failed += 1; // 失败行保留明文，下次再试
    }
  }
  try { await done; } catch {
    return { ok: false, code: 'MOBILE_CACHE_MIGRATE', error: '旧缓存写入失败', hint: '旧记录仍然保留', migrated: 0, failed: legacy.length, kept: true, legacyCharacterId: fallback };
  }
  if (usedFallback) {
    try { await saveMeta('legacyCharacterId', usedFallback); } catch {}
  }
  try {
    if (failed === 0) {
      await saveMeta('cacheVersion', 2);
      await saveMeta('migration', { ok: true, at: ts, migrated, failed: 0 });
    } else {
      await saveMeta('migration', { ok: false, code: 'MOBILE_CACHE_MIGRATE', at: ts, migrated, failed });
    }
  } catch {}
  if (failed > 0) {
    return {
      ok: false, code: 'MOBILE_CACHE_MIGRATE',
      error: `旧缓存还有 ${failed} 条没迁完`,
      hint: '旧记录仍然保留；下次打开会再试',
      migrated, failed, kept: true, legacyCharacterId: usedFallback || fallback,
    };
  }
  return { ok: true, migrated, failed: 0, kept: false, legacyCharacterId: usedFallback || fallback };
}

/** 缓存状态（给「我的」页/调试用；不含钥匙本身）。 */
export async function getCacheStatus() {
  const keyResult = await tryCacheKey();
  let legacyRows = 0;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_MESSAGES, 'readonly');
    const rows = await requestPromise(tx.objectStore(STORE_MESSAGES).getAll());
    legacyRows = rows.filter((row) => row && !(row.v === 2 && row.payload)).length;
  } catch {}
  const cacheVersion = await loadMeta('cacheVersion').catch(() => null);
  const migration = await loadMeta('migration').catch(() => null);
  const keySalt = await loadMeta('keySalt').catch(() => null);
  return {
    ok: true,
    supported: isSupported(),
    cacheVersion: Number(cacheVersion) || 1,
    keyAvailable: keyResult.ok === true,
    keySalt: keySalt ? DEFAULT_KEY_SALT === keySalt ? 'default' : 'custom' : 'missing',
    migration: migration && typeof migration === 'object' ? migration : null,
    legacyRows,
  };
}

/** 测试用：关库、清模块缓存（不会删 IndexedDB 里的数据）。 */
export function resetForTests() {
  const pending = dbPromise;
  dbPromise = null;
  cachedKey = null;
  cachedKeyDeviceId = '';
  keySaltEnsured = false;
  orderSeq = 0;
  if (pending) {
    pending.then((db) => { try { db.close(); } catch {} }, () => {});
  }
}

// ── 外观设置（v2 独立 store；v1 的 meta.settings 打开时懒复制）─────────────

export async function loadSettings() {
  const db = await openDb();
  const tx = db.transaction(STORE_SETTINGS, 'readonly');
  const row = await requestPromise(tx.objectStore(STORE_SETTINGS).get(SETTINGS_KEY));
  return row && typeof row === 'object' && row.value && typeof row.value === 'object' ? row.value : {};
}

export async function saveSettings(value) {
  const db = await openDb();
  const tx = db.transaction(STORE_SETTINGS, 'readwrite');
  tx.objectStore(STORE_SETTINGS).put({ key: SETTINGS_KEY, value: value && typeof value === 'object' ? value : {} });
  await transactionDone(tx);
  return true;
}
