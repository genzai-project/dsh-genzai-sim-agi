/**
 * @file mobile/pet-native-cache-sync.js
 * @role P72-S8-fix 主页面 → 安卓原生共享缓存（`filesDir/pet-overlay/assets/`）的同步小工具（纯逻辑 + 桥调用）：
 *       真机上悬浮 WebView 与主页面不共享 IndexedDB，所以由主页面把**已校验的公开素材原始字节**经
 *       `GenzaiPetBridge` 的 petCacheBegin / petCacheChunk(base64) / petCacheEnd 分块写进原生缓存，悬浮页
 *       再用 `GenzaiOverlayHost.listAssets()/readAsset(id)` 读同一份原生字节，不再依赖主页面 IDB。
 *       - 只传公开清单里的 entry id / mime / 原始字节；不传 token/会话/路径/正文；不做任何网络请求（字节由调用方用 loader 取得）。
 *       - 旧壳/浏览器没有 petCacheBegin/Chunk/End 方法时一律跳过，不影响网页原有播放/缓存。
 * @exports NATIVE_CACHE_CHUNK_BYTES, NATIVE_CACHE_ID_RE, isValidNativeAssetId, nativeCacheBridge, bytesToBase64,
 *          listNativeAssets, clearNativeAssets, pushPetAssetToNative, computeNativePushPlan
 */
import { invokeNativeBridge } from './pet-native-bridge.js';

/** 每块原始字节数（base64 后约 64KB，与 GenzaiShell 保存桥同量级，避免单次桥调用字符串过大）。 */
export const NATIVE_CACHE_CHUNK_BYTES = 48 * 1024;
/** 与原生 `PetOverlayAssets.validId` 同口径：字母数字开头，只含字母数字 . _ -，≤80 字符，不含 `..`。 */
export const NATIVE_CACHE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

export function isValidNativeAssetId(id) {
  return typeof id === 'string' && NATIVE_CACHE_ID_RE.test(id) && !id.includes('..');
}

/** 有 petCacheBegin/Chunk/End 三条桥方法才认为是支持原生共享缓存的新壳；否则 null（旧壳/浏览器）。 */
export function nativeCacheBridge(bridge) {
  if (!bridge || (typeof bridge !== 'object' && typeof bridge !== 'function')) return null;
  for (const method of ['petCacheBegin', 'petCacheChunk', 'petCacheEnd']) {
    if (typeof bridge[method] !== 'function') return null;
  }
  return bridge;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/** 原始字节 → 标准 base64 字符串（分小段拼 binary string，避免 String.fromCharCode(...大数组) 栈溢出）。 */
export function bytesToBase64(bytes) {
  const raw = toBytes(bytes);
  if (!raw || raw.length <= 0) return '';
  if (typeof btoa !== 'function') return '';
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < raw.length; offset += step) {
    binary += String.fromCharCode.apply(null, raw.subarray(offset, Math.min(raw.length, offset + step)));
  }
  try { return btoa(binary); } catch { return ''; }
}

/** 读原生缓存元数据：`{id:{id,mime,size,sha256,at?}}`；桥缺失/失败返回 null（调用方不视为错误）。 */
export async function listNativeAssets(bridge) {
  if (!bridge || typeof bridge.petCacheList !== 'function') return null;
  const reply = await invokeNativeBridge(bridge, 'petCacheList');
  if (!reply || reply.ok !== true || !reply.assets || typeof reply.assets !== 'object') return null;
  return reply.assets;
}

/** 清空原生共享缓存（角色页「清理桌宠素材缓存」时调用；旧壳没有该方法则返回不支持）。 */
export async function clearNativeAssets(bridge) {
  if (!bridge || typeof bridge.petCacheClear !== 'function') return { ok: false, code: 'PET_NATIVE_UNSUPPORTED' };
  return invokeNativeBridge(bridge, 'petCacheClear');
}

/**
 * 把一条已校验素材的原始字节分块写入原生缓存（begin → chunk×N → end；任一步失败即 abort）。
 * @param {object} bridge `window.GenzaiPetBridge`
 * @param {{id:string,mime:string,sha256?:string,bytes?:number}} entry 公开清单条目
 * @param {Uint8Array|ArrayBuffer} bytes 原始素材字节（调用方应已用 loader/sha256 校验）
 * @returns {Promise<{ok:boolean,code?:string,id?:string,size?:number,sha256?:string}>}
 */
export async function pushPetAssetToNative(bridge, entry, bytes) {
  if (!nativeCacheBridge(bridge)) return { ok: false, code: 'PET_NATIVE_UNSUPPORTED' };
  const id = String(entry?.id || '');
  const mime = String(entry?.mime || '').toLowerCase();
  const raw = toBytes(bytes);
  if (!isValidNativeAssetId(id) || !mime || !raw || raw.length <= 0) return { ok: false, code: 'PET_NATIVE_CACHE_INPUT' };
  let begun = false;
  let finished = false;
  try {
    const begin = await invokeNativeBridge(bridge, 'petCacheBegin', id, mime, raw.length);
    if (!begin || begin.ok !== true) return { ok: false, code: String(begin?.code || 'PET_NATIVE_CACHE_BEGIN') };
    begun = true;
    for (let offset = 0; offset < raw.length; offset += NATIVE_CACHE_CHUNK_BYTES) {
      const chunk = raw.subarray(offset, Math.min(raw.length, offset + NATIVE_CACHE_CHUNK_BYTES));
      const reply = await invokeNativeBridge(bridge, 'petCacheChunk', bytesToBase64(chunk));
      if (!reply || reply.ok !== true) {
        try { await invokeNativeBridge(bridge, 'petCacheAbort'); finished = true; } catch { /* ignore */ }
        return { ok: false, code: String(reply?.code || 'PET_NATIVE_CACHE_CHUNK') };
      }
    }
    const end = await invokeNativeBridge(bridge, 'petCacheEnd');
    finished = true; // end 无论成败原生都已清理/关闭临时文件
    if (!end || end.ok !== true) return { ok: false, code: String(end?.code || 'PET_NATIVE_CACHE_END') };
    const sha = String(end.sha256 || '').toLowerCase();
    if (entry.sha256 && sha && sha !== String(entry.sha256).toLowerCase()) return { ok: false, code: 'PET_NATIVE_CACHE_SHA' };
    return { ok: true, id, size: raw.length, sha256: sha };
  } catch {
    return { ok: false, code: 'PET_NATIVE_CACHE_ERROR' };
  } finally {
    if (begun && !finished) {
      try { await invokeNativeBridge(bridge, 'petCacheAbort'); } catch { /* ignore */ }
    }
  }
}

function isFreshInNative(meta, entry) {
  if (!meta || typeof meta !== 'object' || !entry) return false;
  const sha = String(entry.sha256 || '').toLowerCase();
  const size = Number(entry.bytes);
  const metaSha = String(meta.sha256 || '').toLowerCase();
  const metaSize = Number(meta.size);
  if (!Number.isFinite(size) || size <= 0 || metaSize !== size) return false;
  if (!sha) return true;
  return metaSha === sha;
}

/**
 * 计算本轮该补推给原生缓存的条目（已在原生里且 size+sha256 一致的跳过）：
 *   - 动作图：`core` 条目（已缓存→读缓存字节；未缓存且在线→按需下载后推）+ 所有已缓存的 motion 条目；
 *   - 旧帧包：各形态（pro/flash/whale…）的 preview 静态图 + idle 默认循环 + **同形态 pat 摸头反应视频**
 *     （已缓存→推；未缓存且在线→下载后推）+ 已缓存的图片条目；其它大视频只在已缓存时推（不为了推缓存额外下载）。
 * 排序：动作图 core 先、旧帧 preview/idle 其次、其余已缓存动作图/图片随后。
 * @returns {Array<{entry:object,manifest:object,source:'cache'|'network'}>}
 */
export function computeNativePushPlan({ legacyManifest = null, motionManifest = null, cachedIds = null, nativeAssets = {} } = {}) {
  const native = nativeAssets && typeof nativeAssets === 'object' ? nativeAssets : {};
  const cached = cachedIds instanceof Set ? cachedIds : new Set(Array.isArray(cachedIds) ? cachedIds : []);
  const plan = [];
  const seen = new Set();
  const add = (entry, manifest, source) => {
    if (!entry || !entry.id || seen.has(String(entry.id)) || !isValidNativeAssetId(String(entry.id))) return;
    if (isFreshInNative(native[entry.id], entry)) return;
    seen.add(String(entry.id));
    plan.push({ entry, manifest, source });
  };
  if (motionManifest && typeof motionManifest === 'object' && Array.isArray(motionManifest.entries)) {
    const byId = new Map();
    for (const entry of motionManifest.entries) if (entry && entry.id) byId.set(String(entry.id), entry);
    const core = Array.isArray(motionManifest.core) ? motionManifest.core : [];
    for (const id of core) {
      const entry = byId.get(String(id));
      if (!entry) continue;
      add(entry, motionManifest, cached.has(String(id)) ? 'cache' : 'network');
    }
    for (const entry of motionManifest.entries) {
      if (entry && entry.id && cached.has(String(entry.id))) add(entry, motionManifest, 'cache');
    }
  }
  if (legacyManifest && typeof legacyManifest === 'object' && Array.isArray(legacyManifest.entries) && legacyManifest.forms && typeof legacyManifest.forms === 'object') {
    const byId = new Map();
    for (const entry of legacyManifest.entries) if (entry && entry.id) byId.set(String(entry.id), entry);
    const forms = legacyManifest.forms;
    const order = ['pro', 'flash', 'whale'].filter((form) => forms[form] && typeof forms[form] === 'object');
    for (const form of Object.keys(forms)) if (forms[form] && typeof forms[form] === 'object' && !order.includes(form)) order.push(form);
    for (const form of order) {
      const doc = forms[form];
      const previewId = String(doc.preview || (form === 'whale' ? doc.default : '') || '');
      const idleId = String(doc.actions?.idle || doc.default || '');
      const patId = String(doc.actions?.pat || '');
      for (const id of [previewId, idleId]) {
        if (!id) continue;
        const entry = byId.get(String(id));
        if (!entry) continue;
        add(entry, legacyManifest, cached.has(String(id)) ? 'cache' : 'network');
      }
      if (patId) {
        const entry = byId.get(String(patId));
        // P72-S8-fix4：同形态 pat 是点击摸摸反应的素材，已缓存直接推、未缓存且在线也要下载后推（不再只推 preview/idle）。
        if (entry) add(entry, legacyManifest, cached.has(String(patId)) ? 'cache' : 'network');
      }
    }
    for (const entry of legacyManifest.entries) {
      if (!entry || !entry.id || !cached.has(String(entry.id))) continue;
      const mime = String(entry.mime || '').toLowerCase();
      if (entry.kind === 'image' || mime === 'image/png' || mime === 'image/webp' || mime === 'image/jpeg' || mime === 'image/gif') add(entry, legacyManifest, 'cache');
    }
  }
  return plan;
}

export default {
  NATIVE_CACHE_CHUNK_BYTES, NATIVE_CACHE_ID_RE, isValidNativeAssetId, nativeCacheBridge, bytesToBase64,
  listNativeAssets, clearNativeAssets, pushPetAssetToNative, computeNativePushPlan,
};
