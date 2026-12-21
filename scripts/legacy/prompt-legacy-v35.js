/**
 * @file src/prompt-legacy-v35.js
 * @role P53-R10 registry 36 迁移：registry 35 出厂正文的 sha256 清单
 * @note 只用于「逐字等于 v35 出厂」的覆盖清理；用户改过的正文 hash 不同，不会被删。
 *       本文件只列 v36 动过的段：main-checklist、bili-checklist、bili-tools
 *       （各加一句“音乐材料用 video_cli music --materials + 听懂 ≤500 字”）。
 */
export const LEGACY_V35_BODY_HASHES = Object.freeze({
  'main-checklist': 'b37ade348537bcdaeb4d7a4e324eb978e38e207fc30286d4eecba46d2a73361a',
  'bili-checklist': 'b537dbe51e463068de7f91a3a7429d476e3ca3459e178300535344313d2996a3',
  'bili-tools': 'd551a7ec8fbd1b97ab465386d4fce53eda9981ebe2ded36861392967e228fa71',
});
