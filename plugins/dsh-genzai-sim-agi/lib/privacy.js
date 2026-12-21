/**
 * @file lib/privacy.js
 * @role 兼容壳：隐私闸门的权威实现已迁到仓库根 `src/privacy.js`
 * @exports 由 src/privacy.js 原样 re-export
 * @depends ../../../src/privacy.js
 * @note 2026-11-09：宿主与桥接的模型写路径必须共用同一份规则。
 *       保留本文件是为了让 lib/ 里 10 个 `from './privacy.js'` 的旧 import 不用改，
 *       也避免第三方扩展按旧路径引用时断掉。**不要在这里重新抄规则。**
 * @ai 改隐私规则请改 `src/privacy.js`；本文件只做导出。
 */
export * from '../../../src/privacy.js';
