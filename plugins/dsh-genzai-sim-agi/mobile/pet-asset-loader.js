/**
 * @file mobile/pet-asset-loader.js
 * @role P72-S7 手机端桌宠素材统一取字节/缓存层（角色页桌宠页签与后续 S8 悬浮层共用同一约定）：
 *       `genzai-mobile-pet` IndexedDB / store `assets` / key `${packId}@${version}/${entryId}`；
 *       先查缓存并用 manifest 条目的 bytes+sha256 再校验，坏了删掉；允许联网时按条目 id 走既有加密下载，
 *       下载后同样校验通过才写缓存。不存密钥/会话/正文；IndexedDB 不可用由 pet-cache.js 退回内存。
 * @exports createPetAssetLoader, petManifestEntryKey
 */
import { petAssetCacheKey } from './pet-cache.js';
import { verifyPetAsset } from './pet-sync.js';

/** 条目在缓存里的键（与 pet-cache.js 的 petAssetCacheKey 同口径；动作图包/旧帧包共用）。 */
export function petManifestEntryKey(manifest, entryId) {
  if (!manifest || !manifest.id || !manifest.version) return '';
  return petAssetCacheKey(String(manifest.id), String(manifest.version), String(entryId || ''));
}

/**
 * @param {{cache?:object, fetchEntry?:(entry:object)=>Promise<{bytes:Uint8Array|ArrayBuffer}|null>, fetchAsset?:Function,
 *   now?:Function, verify?:(entry:object, bytes:any)=>Promise<boolean>, subtle?:any}} [options]
 */
export function createPetAssetLoader(options = {}) {
  const cache = options.cache || null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const fetchEntry = typeof options.fetchEntry === 'function'
    ? options.fetchEntry
    : (typeof options.fetchAsset === 'function' ? (entry) => options.fetchAsset(entry.id) : null);
  const verify = typeof options.verify === 'function' ? options.verify : verifyPetAsset;
  const subtle = options.subtle;

  async function verifyBytes(entry, bytes) {
    try { return (await verify(entry, bytes, subtle)) === true; } catch { return false; }
  }

  async function cached(entry, manifest) {
    const key = petManifestEntryKey(manifest, entry?.id);
    if (!cache || !key || !entry) return null;
    let rec = null;
    try { rec = await cache.get(key); } catch { rec = null; }
    if (!rec || !rec.bytes) return null;
    if (rec.mime && entry.mime && rec.mime !== entry.mime) {
      try { await cache.remove(key); } catch {}
      return null;
    }
    const ok = await verifyBytes(entry, rec.bytes);
    if (!ok) {
      try { await cache.remove(key); } catch {}
      return null;
    }
    return { rec, key };
  }

  async function isCached(entry, manifest) {
    return Boolean(await cached(entry, manifest));
  }

  /**
   * 取一条素材字节（缓存优先；缓存未命中且允许联网才下载；校验失败不返回/不缓存）。
   * @returns {Promise<{ok:true,key:string,bytes:Uint8Array,mime:string,fromCache:boolean}
   *   | {ok:false,code:string,error:string}>}
   */
  async function load(entry, manifest, { allowNetwork = true, cacheResult = true } = {}) {
    if (!entry || !entry.id) return { ok: false, code: 'PET_ASSET_INVALID', error: '素材条目不对' };
    const key = petManifestEntryKey(manifest, entry.id);
    const hit = await cached(entry, manifest);
    if (hit) {
      const bytes = hit.rec.bytes instanceof Uint8Array ? hit.rec.bytes : new Uint8Array(hit.rec.bytes);
      return { ok: true, key, bytes, mime: String(entry.mime || hit.rec.mime || ''), fromCache: true };
    }
    if (!allowNetwork) return { ok: false, code: 'PET_ASSET_OFFLINE', error: '这个素材还没存到手机' };
    if (typeof fetchEntry !== 'function') return { ok: false, code: 'PET_ASSET_NO_FETCH', error: '现在没法下载素材' };
    let got = null;
    try { got = await fetchEntry(entry); } catch (error) {
      // 服务端业务错误带 code/error/hint；其它异常不暴露堆栈。
      return {
        ok: false,
        code: String(error?.code || 'PET_ASSET_FETCH').slice(0, 40),
        error: String(error?.error || error?.message || '素材没取回来').slice(0, 160),
        hint: String(error?.hint || '').slice(0, 160),
      };
    }
    const raw = got && (got.bytes || got.data);
    if (!raw) return { ok: false, code: 'PET_ASSET_EMPTY', error: '素材是空的' };
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    let valid = await verifyBytes(entry, bytes);
    if (!valid && bytes.length !== Number(entry.bytes) && got && got.entry) {
      // 兼容：调用方传回的 entry 可能带更新的校验值（正常情况下 fetchAssetEntry 已用同一份 entry 校验过）。
      valid = await verifyBytes(got.entry, bytes);
    }
    if (!valid) return { ok: false, code: 'PET_ASSET_CORRUPT', error: '素材校验没通过' };
    if (cache && key && cacheResult) {
      try {
        await cache.put({
          key, packId: String(manifest.id || ''), version: String(manifest.version || ''), entryId: String(entry.id),
          bytes, mime: String(entry.mime || got?.mime || ''), at: Number(now()) || Date.now(),
        });
      } catch { /* 缓存失败不影响这一帧播放（下次重下） */ }
    }
    return { ok: true, key, bytes, mime: String(entry.mime || got?.mime || ''), fromCache: false };
  }

  return { load, cached, isCached, key: petManifestEntryKey };
}

export default { createPetAssetLoader, petManifestEntryKey };
