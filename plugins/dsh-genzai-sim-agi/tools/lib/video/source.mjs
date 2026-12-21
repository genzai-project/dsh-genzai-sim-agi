/**
 * @file video/source.mjs
 * @role 片源适配器注册与统一入口：`resolveSource({kind:'bili'|'file', spec, opts})`。
 * @exports registerAdapter, listAdapters, resolveSource
 * @note 视频核心不 import B站 API：这里只按 kind 懒加载 `adapters/bili.mjs` / `adapters/local.mjs`，
 *       平台细节（view/playurl/WBI/cookie）全部留在适配器里。
 *       `registerAdapter` 给测试/未来平台（链接/屏幕/相机）留口子。
 */
const registry = new Map();

/**
 * 注册一个适配器（同 kind 覆盖）。
 * @param {string} kind
 * @param {{kind?:string, resolve:Function, list?:Function}} adapter
 */
export function registerAdapter(kind, adapter) {
  const id = String(kind ?? '').trim();
  if (!id) throw new Error('registerAdapter: kind 不能为空');
  if (!adapter || typeof adapter.resolve !== 'function') {
    throw new Error(`registerAdapter: ${id} 缺少 resolve()`);
  }
  registry.set(id, adapter);
  return adapter;
}

/** 已注册的 kind（含内置的 bili/file）。 */
export function listAdapters() {
  return [...new Set([...registry.keys(), 'bili', 'file'])];
}

async function adapterFor(kind) {
  const hit = registry.get(kind);
  if (hit) return hit;
  if (kind === 'bili') return (await import('./adapters/bili.mjs')).adapter;
  if (kind === 'file') return (await import('./adapters/local.mjs')).adapter;
  return null;
}

/**
 * 统一取源。
 * @param {{kind?:'bili'|'file'|string, spec:string, opts?:object}} req
 * @returns {Promise<{ok:true, src:object}|{ok:false, code:string, error:string}>}
 */
export async function resolveSource({ kind = 'bili', spec = '', opts = {} } = {}) {
  const id = String(kind ?? '').trim() || 'bili';
  let adapter;
  try {
    adapter = await adapterFor(id);
  } catch (error) {
    return { ok: false, code: 'VIDEO_ADAPTER_LOAD_FAILED', error: `加载 ${id} 适配器失败：${String(error?.message ?? error)}` };
  }
  if (!adapter) {
    return { ok: false, code: 'VIDEO_SOURCE_UNKNOWN_KIND', error: `未知片源类型：${id}（支持 bili / file）` };
  }
  try {
    const result = await adapter.resolve(spec, opts);
    if (!result || result.ok !== true || !result.src) {
      return result && result.ok === false
        ? result
        : { ok: false, code: 'VIDEO_SOURCE_FAILED', error: `${id} 适配器没有返回片源` };
    }
    return { ok: true, src: result.src };
  } catch (error) {
    return { ok: false, code: 'VIDEO_SOURCE_FAILED', error: String(error?.message ?? error).slice(0, 300) };
  }
}
