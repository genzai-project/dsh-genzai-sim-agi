/**
 * @file plugins/dsh-genzai-sim-agi/tool-surface.mjs
 * @role 兼容壳：纯规则已迁到 src/tool-scope.js（MCP server 注册期过滤与 guard 共用一份）。
 * @note 这里只做 re-export，禁止再写一份名单；改名单去 src/tool-scope.js。
 *       保留本文件是因为 preset 里的守卫按相对路径 `./tool-surface.mjs` 引用，且
 *       test-genzai-tool-surface / check-tool-surface 也从这个入口取规则。
 */
export * from '../../src/tool-scope.js';
