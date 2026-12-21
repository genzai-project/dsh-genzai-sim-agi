/**
 * @file src/bridge/route-table.js
 * @role 桥接 HTTP 路由表：method（含 `*` 通配）+ exact pathname / pathname 正则（带捕获组参数）
 * @exports createBridgeRouteTable
 * @note 只做匹配，不做鉴权；鉴权/暂停/模式检查仍在 bridge 中间件。
 * @note 第十五刀：动态路由（/api/slang/:id）用 `pattern` 条目，精确条目仍走 `path`；
 *       `match` 返回 { handler, params, entry }，params 是 RegExp 捕获组（params[0] 为整段）。
 * @note 第十六刀：`method: '*'` 用于保留旧 handler 内部自己判 405/404 的语义；
 *       通配条目必须排在精确方法条目之后。
 */
export function createBridgeRouteTable(entries = []) {
  const table = entries.map((entry, index) => {
    const method = String(entry.method || '').toUpperCase();
    // 不用 `instanceof RegExp`：审计 harness 在 vm 里执行 bridge.js，宿主模块看到的
    // 是另一个 realm 的 RegExp，instanceof 会误判。按 exec 能力鸭子类型判定。
    const isPattern = entry.pattern != null && typeof entry.pattern.exec === 'function';
    const path = isPattern ? '' : String(entry.path || '');
    const pattern = isPattern ? entry.pattern : null;
    if (!method || (!path && !pattern)) throw new Error(`bridge route[${index}] 缺少 method/path 或 method/pattern`);
    if (typeof entry.handler !== 'function') throw new Error(`bridge route[${index}] 缺少 handler`);
    return { method, path, pattern, handler: entry.handler, index };
  });

  return {
    match(method, pathname) {
      const wanted = String(method || '').toUpperCase();
      const path = String(pathname || '');
      for (const entry of table) {
        if (entry.method !== wanted && entry.method !== '*') continue;
        if (entry.pattern) {
          // 非 global 正则不会有 lastIndex 问题；这里仍显式复位，防止调用方传入 /g。
          entry.pattern.lastIndex = 0;
          const matched = entry.pattern.exec(path);
          if (matched) return { handler: entry.handler, params: matched, entry };
        } else if (entry.path === path) {
          return { handler: entry.handler, params: null, entry };
        }
      }
      return null;
    },
    entries: table,
  };
}
