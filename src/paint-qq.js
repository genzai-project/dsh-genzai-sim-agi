/**
 * @file src/paint-qq.js
 * @role 画画 · 主人 QQ 私聊参考图自动存（R6）
 * @exports shouldSavePaintInbound, savePaintInboundReferences, countPaintInboundImages, savePaintInboundFromQqMedia
 * @depends ./paint-config.js, ./paint-inbox.js
 * @note 只存不通知；只有主人私聊 + 画画开着 + 触发词 + 图片；去重/大小/张数在 paint-inbox 里。
 */
import { normalizePaintConfig } from './paint-config.js';
import { isPaintReferenceTrigger, paintInboxConfig, savePaintReference } from './paint-inbox.js';

function paintBlock(config) {
  if (!config || typeof config !== 'object') return {};
  return config.subsystems?.paint && typeof config.subsystems.paint === 'object'
    ? config.subsystems.paint
    : config.paint && typeof config.paint === 'object' ? config.paint : config;
}

/** 只判断“这条消息要不要存”，不做 I/O。 */
export function shouldSavePaintInbound({ kind = '', isOwner = false, text = '', images = 0, config = {} } = {}) {
  if (kind !== 'private' || isOwner !== true) return false;
  if (!Number(images)) return false;
  const conf = normalizePaintConfig(paintBlock(config));
  if (conf.enabled !== true || conf.qqAutoSave === false) return false;
  return isPaintReferenceTrigger(text);
}

function imageParts(parts) {
  const out = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || part.type !== 'image' || typeof part.data !== 'string' || !part.data) continue;
    let buffer = null;
    try { buffer = Buffer.from(part.data, 'base64'); } catch { buffer = null; }
    if (!buffer || !buffer.length) continue;
    out.push({ buffer, filename: String(part.name || `qq-${out.length + 1}.png`) });
  }
  return out;
}

/**
 * 从已解析的 prompt 媒体段里存参考图（不再下载一遍）。
 * parts 形状：{type:'image', mediaType, data(base64), name}
 */
export function savePaintInboundReferences({
  kind = '', isOwner = false, text = '', parts = [], config = {}, character = '', caption = '',
} = {}) {
  const images = imageParts(parts);
  if (!shouldSavePaintInbound({ kind, isOwner, text, images: images.length, config })) {
    return { ok: true, saved: 0, skipped: true };
  }
  const conf = paintInboxConfig(config);
  const limit = Math.min(images.length, conf.maxPerMessage);
  const saved = [];
  const duplicates = [];
  const errors = [];
  for (const image of images.slice(0, limit)) {
    const result = savePaintReference({
      buffer: image.buffer, filename: image.filename, source: 'QQ私聊',
      character, caption: String(caption || text || '').slice(0, 300), config,
    });
    if (result.ok && result.duplicate) duplicates.push(result.path);
    else if (result.ok) saved.push(result.path);
    else errors.push({ code: result.code || 'PAINT_SAVE_FAILED', error: result.error || '' });
  }
  return { ok: errors.length === 0, saved: saved.length, duplicates: duplicates.length, paths: saved, duplicatePaths: duplicates, errors };
}

const QQ_PAINT_IMAGE_KINDS = new Set(['image', 'sticker']);

/** QQ 入站媒体元数据里可当参考图的条数（图片 / 表情包；系统小表情不算）。 */
export function countPaintInboundImages(mediaList) {
  return (Array.isArray(mediaList) ? mediaList : [])
    .filter((media) => media && QQ_PAINT_IMAGE_KINDS.has(media.kind)).length;
}

/**
 * D5-BE-M1：从 QQ 入站媒体元数据（extractMediaFromSegments 的产物）取一次字节并存参考图。
 * - 入站主链只拿得到元数据；这里按候选消息逐张调用 fetchImage（复用 fetchOneBotImage 的校验/上限），
 *   每张只取一次，不再二次下载；条件判断复用 shouldSavePaintInbound。
 * - 本函数不 reject：取图/保存异常都收敛成安全计数与错误码（不带路径、base64、聊天正文）。
 * @returns {Promise<{ok:boolean, saved:number, duplicates:number, skipped?:boolean, paths?:string[], duplicatePaths?:string[], errors?:{code:string}[]}>}
 */
export async function savePaintInboundFromQqMedia({
  kind = '', isOwner = false, text = '', mediaList = [], config = {}, character = '', caption = '', fetchImage = null,
} = {}) {
  const candidates = (Array.isArray(mediaList) ? mediaList : [])
    .filter((media) => media && QQ_PAINT_IMAGE_KINDS.has(media.kind));
  if (!shouldSavePaintInbound({ kind, isOwner, text, images: candidates.length, config })) {
    return { ok: true, saved: 0, duplicates: 0, skipped: true };
  }
  if (typeof fetchImage !== 'function') {
    return { ok: false, saved: 0, duplicates: 0, errors: [{ code: 'PAINT_MEDIA_FETCH_UNAVAILABLE' }] };
  }
  let conf;
  try { conf = paintInboxConfig(config); } catch {
    return { ok: false, saved: 0, duplicates: 0, errors: [{ code: 'PAINT_INBOX_CONFIG' }] };
  }
  const limit = Math.min(candidates.length, conf.maxPerMessage);
  const parts = [];
  const errors = [];
  for (let index = 0; index < candidates.length && parts.length < limit; index += 1) {
    const media = candidates[index];
    let image = null;
    try { image = await fetchImage(media); } catch { image = null; }
    if (!image || typeof image !== 'object' || !image.buffer || !image.buffer.length) {
      errors.push({ code: 'PAINT_MEDIA_FETCH_FAILED' });
      continue;
    }
    const mediaType = String(image.mimeType || 'image/png');
    const ext = (mediaType.split('/')[1] || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    parts.push({
      type: 'image', mediaType,
      data: Buffer.from(image.buffer).toString('base64'),
      name: `qq-${media.kind === 'sticker' ? 'sticker' : 'image'}-${index + 1}.${ext}`,
    });
  }
  if (!parts.length) return { ok: false, saved: 0, duplicates: 0, errors };
  let result;
  try {
    result = savePaintInboundReferences({ kind, isOwner, text, parts, config, character, caption });
  } catch {
    return { ok: false, saved: 0, duplicates: 0, errors: [...errors, { code: 'PAINT_SAVE_EXCEPTION' }] };
  }
  for (const error of Array.isArray(result?.errors) ? result.errors : []) {
    errors.push({ code: String(error?.code || 'PAINT_SAVE_FAILED') });
  }
  return {
    ok: errors.length === 0,
    saved: Number(result?.saved) || 0,
    duplicates: Number(result?.duplicates) || 0,
    paths: Array.isArray(result?.paths) ? result.paths : [],
    duplicatePaths: Array.isArray(result?.duplicatePaths) ? result.duplicatePaths : [],
    errors,
  };
}
