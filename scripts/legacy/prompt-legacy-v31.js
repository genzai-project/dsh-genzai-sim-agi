/**
 * @file src/prompt-legacy-v31.js
 * @role P52 registry 32 迁移：registry 31 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v31 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v32 动过的段：bili-tools（加“看完写一句”）。
 */
export const LEGACY_V31_BODY_HASHES = Object.freeze({
  'bili-tools': '440950037498ad1bcabc3f4c9597a83c35d6f176595a3fed03d1de0750fe5837',
});
