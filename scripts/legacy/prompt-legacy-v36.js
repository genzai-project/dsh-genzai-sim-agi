/**
 * @file src/prompt-legacy-v36.js
 * @role P54-R4 registry 37 迁移：registry 36 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v36 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v37 动过的段：main-checklist、bili-checklist
 *       （各加一句「想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答」）。
 */
export const LEGACY_V36_BODY_HASHES = Object.freeze({
  'main-checklist': '29b634dd0666ef49773c33a0050310ded45d1b6c6fe39b5fc2a9aaaba83465a7',
  'bili-checklist': 'ed912f97ff615d9fe31ecc32a6e939164ce46584845f4e5cb8c42ba6adec6e3d',
});
