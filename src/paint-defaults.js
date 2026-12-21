/**
 * @file src/paint-defaults.js
 * @role 画画系统的固定默认值（路径/端口/模型）——桥接与宿主共用，避免两处漂移
 * @exports DEFAULT_PAINT_GATEWAY_URL, DEFAULT_PAINT_COMFY_URL, DEFAULT_PAINT_LAUNCHER_DIR,
 *          DEFAULT_PAINT_OUTPUT_DIR, DEFAULT_PAINT_INBOX_DIR, DEFAULT_PAINT_MODELS
 * @note 只放“本机约定”，不放用户配置；用户配置在 config.json 的 subsystems.paint。
 */

export const DEFAULT_PAINT_GATEWAY_URL = 'http://127.0.0.1:8190';
export const DEFAULT_PAINT_COMFY_URL = 'http://127.0.0.1:8188';
export const DEFAULT_PAINT_LAUNCHER_DIR = '<本机路径>';
export const DEFAULT_PAINT_OUTPUT_DIR = '<本机路径>';
export const DEFAULT_PAINT_INBOX_DIR = '<本机路径>';

export const DEFAULT_PAINT_MODELS = Object.freeze({
  image: 'image-moss-image',
  edit: 'image-qwen21',
  upscale: 'image-esrgan-upscale',
});
