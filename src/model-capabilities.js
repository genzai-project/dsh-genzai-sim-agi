/**
 * @file src/model-capabilities.js
 * @role 模型图片输入能力判断（纯函数，桥接/测试共用）
 * @exports resolveImageInputSupport, KNOWN_IMAGE_MODEL_IDS
 * @note 目录里 provider 别名查不到条目时，不能把已知多模态模型判成纯文本；
 *       目录明确写了 no-image 时仍尊重目录。
 */

export const KNOWN_IMAGE_MODEL_IDS = Object.freeze(new Set([
  'deepseek-flash',
  'deepseek-v4-flash-vision-exp',
]));

function hasImage(mods) {
  return Array.isArray(mods) && mods.some((m) => /image|vision|image_url/i.test(String(m?.id ?? m?.type ?? m)));
}

/**
 * @param {string} provider
 * @param {string} model
 * @param {Array|null} modalities DSH 目录的 inputModalities；查不到传 null
 * @param {{defaultProvider?:string, defaultModel?:string}} [defaults]
 * @returns {boolean|null} true/false=确定；null=未知，调用方保持旧行为
 */
export function resolveImageInputSupport(provider, model, modalities, { defaultProvider = 'deepseek-official', defaultModel = 'deepseek-flash' } = {}) {
  if (Array.isArray(modalities)) return hasImage(modalities);
  if (KNOWN_IMAGE_MODEL_IDS.has(String(model ?? '').trim().toLowerCase())) return true;
  if (provider !== defaultProvider || model !== defaultModel) return false;
  return null;
}
