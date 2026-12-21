/**
 * @file lib/status-cache.js
 * @role 状态接口的短 TTL 缓存 + 并发单飞 + 主动失效（P36-R4）
 * @exports createStatusCache
 * @depends 无
 * @note 只缓存可重建的状态快照；写动作后必须 invalidate，避免用户看到旧开关/旧进程。
 * @ai 改这里前：① TTL 要短（秒级），默认值由调用方给；② 失效后，进行中的旧请求结果不能再写回；
 *     ③ 不缓存异常（producer 抛错就不写）。
 */

export function createStatusCache({ now = () => Date.now() } = {}) {
  const store = new Map(); // key -> { at, value }
  const inflight = new Map(); // key -> Promise
  const gens = new Map(); // key -> generation

  function generation(key) {
    return gens.get(key) || 0;
  }

  /**
   * 取缓存；过期就重建（同一 key 并发只跑一次 producer）。
   * @param {string} key
   * @param {number} ttlMs
   * @param {() => any} producer
   * @param {{force?: boolean}} [options]
   */
  async function get(key, ttlMs, producer, { force = false } = {}) {
    const name = String(key || '');
    const hit = store.get(name);
    if (!force && hit && now() - hit.at < Math.max(0, Number(ttlMs) || 0)) return hit.value;
    if (!force && inflight.has(name)) return inflight.get(name);
    if (force) {
      store.delete(name);
      gens.set(name, generation(name) + 1);
    }
    // 让每个用过的 key 在 gens 里有基线：invalidate 才能给“正在生产、还没写 store”的请求代数 +1。
    if (!gens.has(name)) gens.set(name, 0);
    const gen = generation(name);
    const promise = (async () => {
      const value = await producer();
      // 生产期间被 invalidate（代数变了）→ 丢弃旧结果，别把刚失效的状态写回来。
      if (generation(name) === gen) store.set(name, { at: now(), value });
      return value;
    })().finally(() => {
      if (inflight.get(name) === promise) inflight.delete(name);
    });
    inflight.set(name, promise);
    return promise;
  }

  function peek(key) {
    const hit = store.get(String(key || ''));
    return hit ? { value: hit.value, at: hit.at, ageMs: now() - hit.at } : null;
  }

  /** 失效全部（prefix 为空）或某前缀；进行中的旧结果也不会再写回。 */
  function invalidate(prefix = '') {
    const p = String(prefix || '');
    const keys = new Set([...store.keys(), ...inflight.keys(), ...gens.keys()]);
    for (const key of keys) {
      if (p && !key.startsWith(p)) continue;
      store.delete(key);
      inflight.delete(key);
      gens.set(key, generation(key) + 1);
    }
  }

  function clear() {
    store.clear();
    inflight.clear();
    gens.clear();
  }

  return { get, peek, invalidate, clear };
}
