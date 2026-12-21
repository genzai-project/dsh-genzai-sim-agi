/**
 * @file lib/qq-mode.js
 * @role 兼容再导出（旧路径 ./qq-mode.js → qq-mode/）
 * @exports name, inject, Config, apply
 * @depends index.js
 * @note 保留只为不打断旧引用；新代码用 qq-mode/index.js。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
// 兼容旧导入路径：真正实现已迁到独立 host-only 包 `qq-mode/`。
// 这里只是 re-export，不再作为 Loader 行直接挂载（见 cordis.patch.yml）。
export { name, inject, Config, apply } from '../qq-mode/index.js';
