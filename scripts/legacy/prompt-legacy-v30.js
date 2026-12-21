/**
 * @file src/prompt-legacy-v30.js
 * @role P52 registry 31 迁移：registry 30 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v30 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v31 动过的段：self-unity / main-checklist / qq-checklist。
 */
export const LEGACY_V30_BODY_HASHES = Object.freeze({
  'self-unity': '9fda1121f4da4b7634c1148c1f6f2bed2fc9af2dd82e07fc9b2927f8cfb465c7',
  'main-checklist': 'e5fa6fc06cc1ddc95cf8c23656c581b2bce96edbce2d029bb26b2f5d401c48fd',
  'qq-checklist': '458c19c90f4d3aab68b8a12c2758d5524d10361000c895c858f4e72683934688',
});
