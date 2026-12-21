/**
 * @file lib/paint.js
 * @role 画画选型/输出命名/错误码（配置归一在 src/paint-config.js）
 * @exports DEFAULT_PAINT_CONFIG, normalizePaintConfig, paintConfigFrom, isLoopbackPaintUrl,
 *          choosePaintModel, outputFileName, paintError, formatPaintDuration
 * @depends ../../../src/paint-config.js、../../../src/paint-defaults.js
 * @note 配置只认 config.json 的 subsystems.paint；这里不再重复写一份归一。
 */
import { DEFAULT_PAINT_MODELS } from '../../../src/paint-defaults.js';
import {
  DEFAULT_PAINT_CONFIG, isLoopbackPaintUrl, normalizePaintConfig, paintConfigFrom,
} from '../../../src/paint-config.js';

export { DEFAULT_PAINT_CONFIG, isLoopbackPaintUrl, normalizePaintConfig, paintConfigFrom };

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isAvailable(entry) {
  return entry && entry.available !== false;
}

function supportsKind(entry, kind) {
  if (!isAvailable(entry)) return false;
  if (kind === 'upscale') return entry.category === 'upscale';
  if (kind === 'video') return entry.type === 'video' && entry.category !== 'upscale';
  if (entry.type !== 'image' || entry.category === 'upscale') return false;
  const variants = Array.isArray(entry.variants) ? entry.variants : [];
  const id = String(entry.id || '');
  if (kind === 'edit') return variants.includes('edit') || /(^|[-_])edit([-_]|$)/i.test(id);
  if (kind === 'inpaint') return variants.includes('inpaint') || /(^|[-_])inpaint([-_]|$)/i.test(id);
  if (kind === 'outpaint') return variants.includes('outpaint') || /(^|[-_])outpaint([-_]|$)/i.test(id);
  if (kind === 'remove') return variants.includes('remove') || /(^|[-_])remove([-_]|$)/i.test(id);
  if (kind === 'angle') return variants.includes('scene') || variants.includes('character') || /(^|[-_])angle([-_]|$)/i.test(id);
  if (variants.length) return variants.includes('t2i') || variants.includes('edit');
  return true;
}

/**
 * 选工作流：请求的可用就用；否则按默认/备选顺序挑第一个可用的。
 * @param {{kind:'image'|'edit'|'upscale', requested?:string, workflows?:object[], config?:object}} input
 * @returns {{model:string, reason:string, requested:string}|null}
 */
export function choosePaintModel({ kind = 'image', requested = '', workflows = [], config = DEFAULT_PAINT_CONFIG } = {}) {
  const k = ['image', 'edit', 'inpaint', 'outpaint', 'remove', 'angle', 'upscale', 'video'].includes(kind) ? kind : 'image';
  const list = Array.isArray(workflows) ? workflows : [];
  const want = String(requested ?? '').trim();
  if (want) {
    const hit = list.find((entry) => entry.id === want);
    if (hit && supportsKind(hit, k)) return { model: hit.id, reason: 'requested', requested: want };
  }
  const defaults = plain(config?.defaultModels);
  const fallback = k === 'image'
    ? [defaults.image, DEFAULT_PAINT_MODELS.image, 'image-qwen21', 'image-qwen21-t2i']
    : k === 'edit'
      ? [defaults.edit, DEFAULT_PAINT_MODELS.edit, 'image-qwen21']
      : k === 'inpaint'
        ? ['image-qwen21', 'image-qwen21-inpaint']
        : k === 'outpaint'
          ? ['image-qwen21', 'image-qwen21-outpaint']
          : k === 'remove'
            ? ['image-qwen21']
            : k === 'angle'
              ? ['image-qwen21-angle', 'image-qwen21-angle-2']
              : k === 'video'
                ? ['video-wan22-t2v']
                : [defaults.upscale, DEFAULT_PAINT_MODELS.upscale, 'image-seedvr2-upscale'];
  for (const id of fallback.map((item) => String(item ?? '').trim()).filter(Boolean)) {
    const hit = list.find((entry) => entry.id === id);
    if (hit && supportsKind(hit, k)) return { model: hit.id, reason: 'fallback', requested: want };
  }
  const any = list.find((entry) => supportsKind(entry, k));
  return any ? { model: any.id, reason: 'auto', requested: want } : null;
}

/** 输出文件名：角色_001.png；角色名清洗、序号补 3 位。 */
export function outputFileName({ character = '', seq = 1, ext = 'png' } = {}) {
  const name = String(character ?? '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 40)
    .trim() || 'GENZAI';
  const n = Math.max(1, Math.round(Number(seq) || 1));
  return `${name}_${String(n).padStart(3, '0')}.${String(ext || 'png').replace(/^\./, '')}`;
}

/** 统一错误对象：code/error/hint 三件套。 */
export function paintError(code, message, hint = '', extra = {}) {
  const error = new Error(String(message || code || '画画失败'));
  error.code = String(code || 'PAINT_FAILED');
  if (hint) error.hint = String(hint);
  Object.assign(error, extra);
  return error;
}

export function formatPaintDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${n}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`;
}
