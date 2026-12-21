/**
 * @file prompt-legacy-v37.js
 * @role registry 37 的出厂正文指纹（只用于 37→38 迁移清理）。
 * @exports LEGACY_V37_BODY_HASHES
 * @note 本文件只列 v38 动过的段：main-checklist、bili-checklist。
 *       逐字等于旧出厂才删；用户改过的正文/自定义段一律保留。
 */
export const LEGACY_V37_BODY_HASHES = Object.freeze({
  'main-checklist': '373a30d2b619ce63090a67f30522411ad9f2f35dabbfa10cf8cc8b6e4208e1e5',
  'bili-checklist': 'b4e1113ec86c8551ce71723d5fb336218e8fa5fa1d46cb1a7371b3a71505809a',
});
