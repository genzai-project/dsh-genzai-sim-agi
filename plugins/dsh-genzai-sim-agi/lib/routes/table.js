/**
 * @file lib/routes/table.js
 * @role 表驱动路由：exact / prefix 两种匹配，统一交给 handler
 * @exports createRouteTable
 * @depends 无
 */

/**
 * @param {Array<{path:string, exact?:boolean, handler:Function}>} entries
 */
export function createRouteTable(entries = []) {
  const table = entries.map((entry, index) => {
    const path = String(entry.path || '');
    if (!path) throw new Error(`route[${index}] 缺少 path`);
    if (typeof entry.handler !== 'function') throw new Error(`route[${index}] 缺少 handler`);
    return {
      path,
      exact: entry.exact !== false,
      handler: entry.handler,
      index,
    };
  });
  // 长路径优先：/persona/layers 不能被 /persona 前缀抢走。
  table.sort((a, b) => (b.exact === a.exact ? b.path.length - a.path.length : (a.exact ? -1 : 1)));

  function match(pathname) {
    for (const entry of table) {
      if (entry.exact ? pathname === entry.path : pathname.startsWith(entry.path)) return entry;
    }
    return null;
  }

  return { match, entries: table };
}
