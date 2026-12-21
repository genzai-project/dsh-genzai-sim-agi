/**
 * @file src/prompt-legacy-v34.js
 * @role P53-R6 registry 35 迁移：registry 34 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v34 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v35 动过的段：main-checklist、bili-checklist
 *       （各加一句 video_cli 与 bili_cli 的分工）。
 */
export const LEGACY_V34_BODY_HASHES = Object.freeze({
  'main-checklist': '866faad7d11c21d42491aee1edde1b7de97dade302265e91db9d46740e0e88b3',
  'bili-checklist': 'fd194da119aa8bdd58b878de5fc8beb29aa8adbf7371458be58fcd7042657d05',
});
