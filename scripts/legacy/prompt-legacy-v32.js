/**
 * @file src/prompt-legacy-v32.js
 * @role P52 registry 33 迁移：registry 32 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v32 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v33 动过的段：qq-expression（加去八股提醒）。
 */
export const LEGACY_V32_BODY_HASHES = Object.freeze({
  'qq-expression': '5bed51eee5eb3c6a503d72a9777d2ecfb6a9d728c0a675dffc110c1071dacabb',
});
