/**
 * @file src/secret-codec.js
 * @role 秘密字段的版本化信封：`dpapi:v1:<base64>`；旧明文原样兼容。
 * @exports PREFIX, isSecretEnvelope, encodeSecret, decodeSecret, clearSecretCache, secretCacheSize
 * @note 不打印值；decode 失败给稳定 code，不把密文/明文塞进错误。
 * @note 成功解出的明文按**密文串**缓存在进程内存里（上限 128 条，不落盘、不打日志）。
 */
import { protectString, unprotectString } from './windows-dpapi.js';

export const PREFIX = 'dpapi:v1:';

// 为什么按密文缓存：DPAPI 解密要起 PowerShell，单次约 1.3 s；而调用方经常在一次请求里
// 把同一份 config 读 2–4 次。密文不变 ⇒ 明文不变，缓存天然安全，不需要 TTL/失效逻辑；
// 换 token 会生成新密文，自然 miss。失败结果不缓存（换 Windows 用户后重试仍有明确报错）。
const CACHE_LIMIT = 128;
/** @type {Map<string, string>} payload -> plaintext */
const secretCache = new Map();

export function isSecretEnvelope(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/**
 * @param {string} value
 * @param {{protect?: (plain:string)=>string}} [opts]
 */
export function encodeSecret(value, { protect = protectString } = {}) {
  if (value == null) return value;
  if (typeof value !== 'string') return value;
  if (!value) return value;
  if (isSecretEnvelope(value)) return value;
  return `${PREFIX}${protect(value)}`;
}

/**
 * @param {string} value
 * @param {{unprotect?: (blob:string)=>string, cache?: boolean}} [opts]
 *   `cache` 省略时：只有走默认 `unprotectString`（生产路径）才缓存；
 *   测试注入 mock 时默认不缓存，显式传 `cache: true` 才启用，避免 mock 污染真实缓存。
 */
export function decodeSecret(value, { unprotect = unprotectString, cache } = {}) {
  if (typeof value !== 'string' || !isSecretEnvelope(value)) return value;
  const payload = value.slice(PREFIX.length);
  const useCache = cache ?? (unprotect === unprotectString);
  if (useCache) {
    const hit = secretCache.get(payload);
    if (hit !== undefined) return hit;
  }
  try {
    const plain = unprotect(payload);
    if (typeof plain !== 'string' || !plain) {
      const error = new Error('DPAPI 解密结果为空');
      error.code = 'SECRET_DECODE_FAILED';
      throw error;
    }
    if (useCache) {
      if (!secretCache.has(payload) && secretCache.size >= CACHE_LIMIT) {
        secretCache.delete(secretCache.keys().next().value);
      }
      secretCache.set(payload, plain);
    }
    return plain;
  } catch (cause) {
    if (cause?.code === 'SECRET_DECODE_FAILED') throw cause;
    const error = new Error(`秘密字段解密失败（${cause?.code ?? 'DPAPI_FAILED'}）：请确认使用同一 Windows 用户，或从迁移备份恢复`);
    error.code = 'SECRET_DECODE_FAILED';
    throw error;
  }
}

/** 测试/进程收尾用；生产代码不需要主动清。 */
export function clearSecretCache() {
  secretCache.clear();
}

/** 只读统计（便于测试与诊断，不暴露值）。 */
export function secretCacheSize() {
  return secretCache.size;
}
