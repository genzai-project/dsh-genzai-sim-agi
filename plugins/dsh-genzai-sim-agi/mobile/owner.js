/**
 * @file mobile/owner.js
 * @role P65-R4 主人本机资料：昵称 ≤20、签名 ≤60（压换行）、头像 ≤2MB；P68-R3 起选图后先走
 *       圆形裁剪器（拖动 + 滑块/双指缩放），只把裁好的 256×256 正方形压成 data URL 存进本机
 *       IndexedDB `settings.ownerProfile`（只在这台手机上，换手机重填）。
 * @exports OWNER_NAME_MAX, OWNER_SIGNATURE_MAX, OWNER_AVATAR_MAX_BYTES, OWNER_AVATAR_EDGE,
 *          AVATAR_CROP_SIZE, AVATAR_CROP_MIN_ZOOM, AVATAR_CROP_MAX_ZOOM, AVATAR_CROP_MIN_EDGE,
 *          emptyOwnerProfile, validateOwnerProfile, compressOwnerAvatar, coverScaleFor,
 *          clampCropOffset, planCrop, cropOwnerAvatar,
 *          loadOwnerProfile, saveOwnerProfile
 * @deps ./db.js（loadSettings/saveSettings）、./ui.js（el / setCssVar）
 * @note ① 用户内容只用纯文本；头像只接受 data:image/(jpeg|png|webp)，不接受任何外部地址；
 *       ② 校验/裁剪几何是纯函数（Node 可测）；canvas/createImageBitmap 只在 compressOwnerAvatar /
 *          cropOwnerAvatar 里用，导入本模块不碰 DOM；
 *       ③ 保存只合并 ownerProfile 字段，不覆盖主题/字号/排序等其它本机设置；
 *       ④ 「不传原图」：只有 canvas 画出来的 256×256 会变成 data URL；原文件只用来解码，从不读成
 *          data URL、不上传。
 */
import * as db from './db.js';
import { el, setCssVar } from './ui.js';

export const OWNER_NAME_MAX = 20;
export const OWNER_SIGNATURE_MAX = 60;
export const OWNER_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const OWNER_AVATAR_EDGE = 512;

/** P68-R3：头像裁剪产出固定 256×256 正方形（圆形蒙版只由显示层做；各家裁圆不一致）。 */
export const AVATAR_CROP_SIZE = 256;
export const AVATAR_CROP_MIN_ZOOM = 1;
export const AVATAR_CROP_MAX_ZOOM = 4;
/** 小于这个边长的图给了提示，但不阻止（放大后可能发糊）。 */
export const AVATAR_CROP_MIN_EDGE = 256;
/** 取景框里显示的预览图最长边（源图再大也只画这么小，省内存）。 */
export const AVATAR_CROP_PREVIEW_MAX = 1024;

const AVATAR_DATA_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

function pointsOf(text) {
  return Array.from(String(text ?? ''));
}

/** 单行文本：去控制字符、压空白、去首尾。 */
function oneLine(raw, max) {
  const cleaned = String(raw ?? '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = pointsOf(cleaned);
  return points.length > max ? points.slice(0, max).join('') : points.join('');
}

/** 空资料（昵称留空时页面显示「主人」）。 */
export function emptyOwnerProfile() {
  return { nickname: '', signature: '', avatar: '', updatedAt: 0 };
}

/** 头像是不是合法的本机 data URL（按 base64 估算原始字节，≤2MB）。 */
export function avatarIsValid(value) {
  const text = String(value ?? '');
  if (!text) return true;
  if (text.length > OWNER_AVATAR_MAX_BYTES * 2) return false;
  if (!AVATAR_DATA_RE.test(text)) return false;
  const base64 = text.slice(text.indexOf(',') + 1);
  const bytes = Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
  return bytes > 0 && bytes <= OWNER_AVATAR_MAX_BYTES;
}

/**
 * 校验/规范化主人资料（纯函数）。
 * @param {object|string} input
 * @returns {{ok:boolean, profile:object, errors:string[]}}
 */
export function validateOwnerProfile(input) {
  const errors = [];
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const nickname = oneLine(raw.nickname, OWNER_NAME_MAX);
  if (String(raw.nickname ?? '').trim() && !nickname) errors.push('昵称不能只有空格');
  const signature = oneLine(raw.signature, OWNER_SIGNATURE_MAX);
  const avatar = String(raw.avatar ?? '').trim();
  if (!avatarIsValid(avatar)) errors.push('头像只接受本机压好的图片（JPEG/PNG/WebP，≤2MB）');
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Number(raw.updatedAt) : 0;
  return {
    ok: errors.length === 0,
    profile: errors.length === 0
      ? { nickname, signature, avatar: avatar || '', updatedAt }
      : emptyOwnerProfile(),
    errors,
  };
}

// ── P68-R3：裁剪几何（纯函数；屏幕取景框 → 源图正方形 → 256×256）──────────────

function positiveOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 让整张图刚好盖住方形取景框的最小缩放（CSS px / 源像素）。
 * @returns {number} 0 表示参数不可用
 */
export function coverScaleFor(imageWidth, imageHeight, viewport) {
  const width = positiveOf(imageWidth);
  const height = positiveOf(imageHeight);
  const view = positiveOf(viewport);
  if (!width || !height || !view) return 0;
  return Math.max(view / width, view / height);
}

/**
 * 平移夹紧：图不能露边（offset 是取景框里的 CSS px，图居中时为正负两个方向）。
 * @returns {{x:number, y:number}}
 */
export function clampCropOffset(offsetX, offsetY, imageWidth, imageHeight, scale, viewport) {
  const width = positiveOf(imageWidth);
  const height = positiveOf(imageHeight);
  const view = positiveOf(viewport);
  const zoomScale = positiveOf(scale);
  if (!width || !height || !view || !zoomScale) return { x: 0, y: 0 };
  const maxX = Math.max(0, (width * zoomScale - view) / 2);
  const maxY = Math.max(0, (height * zoomScale - view) / 2);
  const clamp = (value, max) => Math.max(-max, Math.min(max, Number(value) || 0));
  return { x: clamp(offsetX, maxX), y: clamp(offsetY, maxY) };
}

/**
 * 裁剪几何：屏幕方形取景框 → 源图像素正方形矩形，固定映射到 256×256。
 * @param {{imageWidth:number, imageHeight:number, viewport:number, zoom?:number,
 *   offsetX?:number, offsetY?:number}} input
 * @returns {{ok:boolean, scale?:number, zoom?:number, offsetX?:number, offsetY?:number,
 *   source?:{sx:number, sy:number, sw:number, sh:number}, output?:number, tiny?:boolean,
 *   hint?:string, error?:string}}
 */
export function planCrop(input = {}) {
  const width = positiveOf(input.imageWidth);
  const height = positiveOf(input.imageHeight);
  const viewport = positiveOf(input.viewport);
  if (!width || !height || !viewport) {
    return { ok: false, error: '这张图读不出来', hint: '换一张普通照片' };
  }
  const cover = coverScaleFor(width, height, viewport);
  const wanted = Number(input.zoom);
  const zoom = Math.max(
    AVATAR_CROP_MIN_ZOOM,
    Math.min(AVATAR_CROP_MAX_ZOOM, Number.isFinite(wanted) && wanted > 0 ? wanted : AVATAR_CROP_MIN_ZOOM),
  );
  const scale = cover * zoom;
  const offsets = clampCropOffset(input.offsetX, input.offsetY, width, height, scale, viewport);
  const side = viewport / scale;
  let sx = width / 2 - offsets.x / scale - side / 2;
  let sy = height / 2 - offsets.y / scale - side / 2;
  sx = Math.max(0, Math.min(width - side, sx));
  sy = Math.max(0, Math.min(height - side, sy));
  const tiny = Math.min(width, height) < AVATAR_CROP_MIN_EDGE;
  return {
    ok: true,
    scale,
    zoom,
    offsetX: offsets.x,
    offsetY: offsets.y,
    source: { sx, sy, sw: side, sh: side },
    output: AVATAR_CROP_SIZE,
    tiny,
    hint: tiny
      ? `这张图只有 ${Math.round(width)}×${Math.round(height)}，放大后会发糊`
      : '',
  };
}

// ── 编码链（压缩共用；原文件只解码，不读成 data URL）──────────────────────────

function dataUrlOf(blob) {
  return new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('头像读不出来'));
      reader.readAsDataURL(blob);
    } catch {
      reject(new Error('头像读不出来'));
    }
  });
}

function blobOf(canvas, mime, quality) {
  return new Promise((resolve) => {
    try { canvas.toBlob((value) => resolve(value), mime, quality); } catch { resolve(null); }
  });
}

/** 共同压缩链：canvas → WebP/JPEG（≤2MB）→ data URL。 */
async function avatarFromCanvas(canvas) {
  const blob = await blobOf(canvas, 'image/jpeg', 0.82);
  if (!blob) return { ok: false, error: '头像压不出来', hint: '换一张图再试' };
  const avatar = await dataUrlOf(blob);
  if (!avatarIsValid(avatar)) return { ok: false, error: '头像格式不对', hint: '换一张普通照片' };
  return { ok: true, avatar };
}

/**
 * 头像：源文件 ≤2MB，长边压到 512px 的 JPEG data URL。
 * （没有裁剪器时的退路；正常入口是 cropOwnerAvatar。）
 * @param {File|Blob} file
 * @returns {Promise<{ok:boolean, avatar?:string, error?:string, hint?:string}>}
 */
export async function compressOwnerAvatar(file) {
  if (!file) return { ok: false, error: '没选图片', hint: '重新选一张' };
  const size = Number(file.size) || 0;
  if (size <= 0) return { ok: false, error: '这张图是空的', hint: '换一张' };
  if (size > OWNER_AVATAR_MAX_BYTES) {
    return { ok: false, error: `头像太大（${(size / 1024 / 1024).toFixed(1)}MB，最多 2MB）`, hint: '先在相册里裁小一点' };
  }
  let bitmap = null;
  try {
    if (typeof createImageBitmap !== 'function') {
      return { ok: false, error: '这台手机的浏览器不能压图', hint: '换一台手机或换浏览器' };
    }
    bitmap = await createImageBitmap(file);
    const longEdge = Math.max(Number(bitmap.width) || 0, Number(bitmap.height) || 0);
    if (!longEdge) return { ok: false, error: '这张图读不出来', hint: '换一张图' };
    const ratio = Math.min(1, OWNER_AVATAR_EDGE / longEdge);
    const width = Math.max(1, Math.round((Number(bitmap.width) || 1) * ratio));
    const height = Math.max(1, Math.round((Number(bitmap.height) || 1) * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return { ok: false, error: '这台手机不能压图', hint: '换一台手机' };
    context.drawImage(bitmap, 0, 0, width, height);
    return await avatarFromCanvas(canvas);
  } catch {
    return { ok: false, error: '这张图读不出来', hint: '换一张图再试' };
  } finally {
    try { bitmap?.close?.(); } catch {}
  }
}

/** 解码：EXIF 方向要正（from-image）；不支持该选项时退回普通解码。 */
async function decodeAvatarFile(file) {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {}
  try {
    return await createImageBitmap(file);
  } catch {}
  return null;
}

/** 把裁剪计划画成 256×256，编码走 WebP（不支持就 JPEG）压缩链。 */
async function encodeCroppedAvatar(bitmap, plan) {
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_CROP_SIZE;
  canvas.height = AVATAR_CROP_SIZE;
  const context = canvas.getContext('2d');
  if (!context) return { ok: false, error: '这台手机不能裁图', hint: '换一台手机' };
  context.drawImage(
    bitmap,
    plan.source.sx, plan.source.sy, plan.source.sw, plan.source.sh,
    0, 0, AVATAR_CROP_SIZE, AVATAR_CROP_SIZE,
  );
  let blob = await blobOf(canvas, 'image/webp', 0.85);
  if (!blob || blob.type !== 'image/webp') blob = await blobOf(canvas, 'image/jpeg', 0.82);
  if (!blob) return { ok: false, error: '头像压不出来', hint: '换一张图再试' };
  const avatar = await dataUrlOf(blob);
  if (!avatarIsValid(avatar)) return { ok: false, error: '头像格式不对', hint: '换一张普通照片' };
  return { ok: true, avatar, size: AVATAR_CROP_SIZE, mime: String(blob.type || ''), bytes: Number(blob.size) || 0 };
}

/**
 * 圆形裁剪器：圆形蒙版 + 外部压暗；拖动平移，滑块/双指缩放；「取消 / 用这张」。
 * 只有「用这张」才 resolve 出裁剪计划；取消给 `{ok:false, canceled:true}`。
 * @param {ImageBitmap} bitmap 已按 EXIF 摆正的位图
 * @returns {Promise<object>} 裁剪计划（含 source 矩形）或失败/取消
 */
function mountCropper(bitmap) {
  const imageWidth = Number(bitmap?.width) || 0;
  const imageHeight = Number(bitmap?.height) || 0;
  return new Promise((resolve) => {
    if (!imageWidth || !imageHeight || typeof document === 'undefined' || !document.body) {
      resolve({ ok: false, error: '这张图读不出来', hint: '换一张普通照片' });
      return;
    }
    const previewScale = Math.min(1, AVATAR_CROP_PREVIEW_MAX / Math.max(imageWidth, imageHeight));
    const previewWidth = Math.max(1, Math.round(imageWidth * previewScale));
    const previewHeight = Math.max(1, Math.round(imageHeight * previewScale));
    // 取景框：面板最宽 360、左右各 16 内边距；小屏按可用宽度收窄，保证 0 横向溢出。
    const panelWidth = Math.min(360, (Number(window.innerWidth) || 360) - 32);
    let viewport = Math.max(180, Math.min(320, panelWidth - 32));
    const tilt = previewWidth / imageWidth;
    const cropState = { zoom: AVATAR_CROP_MIN_ZOOM, offsetX: 0, offsetY: 0 };

    const overlay = el('div', {
      className: 'crop-overlay',
      attrs: { id: 'avatar-crop', role: 'dialog', 'aria-modal': 'true', 'aria-label': '调整头像' },
    });
    const backdrop = el('div', { className: 'crop-backdrop' });
    const panel = el('div', { className: 'crop-panel', attrs: { id: 'avatar-crop-panel' } });
    const title = el('h2', { className: 'crop-title', text: '调整头像' });
    const stage = el('div', { className: 'crop-stage', attrs: { id: 'avatar-crop-stage' } });
    const preview = el('canvas', {
      className: 'crop-preview',
      attrs: { id: 'avatar-crop-preview', 'aria-hidden': 'true' },
    });
    preview.width = previewWidth;
    preview.height = previewHeight;
    const context = preview.getContext('2d');
    if (!context) {
      resolve({ ok: false, error: '这台手机不能裁图', hint: '换一台手机' });
      return;
    }
    context.drawImage(bitmap, 0, 0, previewWidth, previewHeight);
    const mask = el('span', { className: 'crop-mask', attrs: { 'aria-hidden': 'true' } });
    const ring = el('span', { className: 'crop-ring', attrs: { 'aria-hidden': 'true' } });
    stage.append(preview, mask, ring);

    const hint = el('p', {
      className: 'crop-hint',
      text: '拖动移动位置，滑块缩放；圆圈里就是最终头像（只存 256×256）。',
      attrs: { id: 'avatar-crop-hint' },
    });
    const zoomRow = el('label', { className: 'crop-zoom-field', attrs: { for: 'avatar-crop-zoom' } });
    zoomRow.append(el('span', { className: 'crop-zoom-label', text: '缩放' }));
    const slider = el('input', {
      className: 'crop-zoom',
      attrs: {
        id: 'avatar-crop-zoom', type: 'range', min: '100', max: '400', step: '5', value: '100',
        'aria-label': '缩放图片',
      },
    });
    zoomRow.append(slider);
    const actions = el('div', { className: 'crop-actions' });
    const cancel = el('button', {
      className: 'btn btn-ghost', text: '取消', attrs: { type: 'button', id: 'avatar-crop-cancel' },
    });
    const confirm = el('button', {
      className: 'btn btn-primary', text: '用这张', attrs: { type: 'button', id: 'avatar-crop-confirm' },
    });
    actions.append(cancel, confirm);
    panel.append(title, stage, hint, zoomRow, actions);
    overlay.append(backdrop, panel);
    setCssVar(overlay, '--crop-viewport', `${viewport}px`);

    let settled = false;
    let drag = null;
    let pinch = null;
    const pointers = new Map();

    const currentPlan = () => planCrop({
      imageWidth, imageHeight, viewport,
      zoom: cropState.zoom, offsetX: cropState.offsetX, offsetY: cropState.offsetY,
    });

    /** 把当前裁剪状态画到预览上（只写 CSS 变量，不写内联 style 字符串）。 */
    function paint() {
      const plan = currentPlan();
      if (!plan.ok) return plan;
      cropState.zoom = plan.zoom;
      cropState.offsetX = plan.offsetX;
      cropState.offsetY = plan.offsetY;
      setCssVar(preview, '--crop-x', `${plan.offsetX}px`);
      setCssVar(preview, '--crop-y', `${plan.offsetY}px`);
      setCssVar(preview, '--crop-scale', String(plan.scale / tilt));
      const sliderValue = String(Math.round(plan.zoom * 100));
      if (slider.value !== sliderValue) slider.value = sliderValue;
      hint.textContent = plan.tiny
        ? plan.hint
        : '拖动移动位置，滑块缩放；圆圈里就是最终头像（只存 256×256）。';
      return plan;
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      try { overlay.remove(); } catch {}
      resolve(result);
    }

    const canceled = { ok: false, canceled: true, error: '取消了裁剪', hint: '没有保存' };

    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(canceled);
      }
    }

    cancel.addEventListener('click', () => finish(canceled));
    confirm.addEventListener('click', () => {
      const plan = paint();
      if (!plan || plan.ok !== true) {
        finish({ ok: false, error: '这张图读不出来', hint: '换一张图再试' });
        return;
      }
      finish(plan);
    });
    slider.addEventListener('input', () => {
      const value = Number(slider.value) / 100;
      cropState.zoom = Math.max(AVATAR_CROP_MIN_ZOOM, Math.min(AVATAR_CROP_MAX_ZOOM, Number.isFinite(value) ? value : 1));
      paint();
    });

    function syncDragFromPointer() {
      const [first] = [...pointers.values()];
      if (!first) { drag = null; return; }
      drag = { startX: first.x, startY: first.y, baseX: cropState.offsetX, baseY: cropState.offsetY };
    }

    stage.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      pointers.set(event.pointerId, { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 });
      try { stage.setPointerCapture?.(event.pointerId); } catch {}
      if (pointers.size === 1) {
        pinch = null;
        syncDragFromPointer();
      } else if (pointers.size === 2) {
        drag = null;
        const [a, b] = [...pointers.values()];
        pinch = {
          distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          zoom: cropState.zoom,
        };
      }
    });
    stage.addEventListener('pointermove', (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 });
      if (pointers.size >= 2 && pinch) {
        const [a, b] = [...pointers.values()];
        const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        cropState.zoom = Math.max(
          AVATAR_CROP_MIN_ZOOM,
          Math.min(AVATAR_CROP_MAX_ZOOM, pinch.zoom * (distance / pinch.distance)),
        );
        paint();
        return;
      }
      if (drag) {
        cropState.offsetX = drag.baseX + ((Number(event.clientX) || 0) - drag.startX);
        cropState.offsetY = drag.baseY + ((Number(event.clientY) || 0) - drag.startY);
        paint();
      }
    });
    function endPointer(event) {
      pointers.delete(event.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 1) syncDragFromPointer();
      else if (pointers.size === 0) drag = null;
    }
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('pointerleave', endPointer);

    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    // 以真实排版宽度为准（不同浏览器/字号下 stage 可能被收窄 1–2px）。
    const measured = Math.round(Number(stage.clientWidth) || 0);
    if (measured > 0) viewport = measured;
    setCssVar(overlay, '--crop-viewport', `${viewport}px`);
    paint();
    try { slider.focus({ preventScroll: true }); } catch {}
  });
}

/**
 * 主人头像入口：选图 → 圆形裁剪（可取消）→ 只产出 256×256 的 data URL。
 * 取消返回 `{ok:false, canceled:true}`，页面不该当错误弹提示。
 * @param {File|Blob} file
 * @returns {Promise<{ok:boolean, avatar?:string, size?:number, mime?:string, bytes?:number,
 *   canceled?:boolean, error?:string, hint?:string}>}
 */
export async function cropOwnerAvatar(file) {
  if (!file) return { ok: false, error: '没选图片', hint: '重新选一张' };
  const size = Number(file.size) || 0;
  if (size <= 0) return { ok: false, error: '这张图是空的', hint: '换一张' };
  if (size > OWNER_AVATAR_MAX_BYTES) {
    return { ok: false, error: `头像太大（${(size / 1024 / 1024).toFixed(1)}MB，最多 2MB）`, hint: '先在相册里裁小一点' };
  }
  if (typeof document === 'undefined') return compressOwnerAvatar(file);
  const bitmap = await decodeAvatarFile(file);
  if (!bitmap) {
    // 老浏览器没有 createImageBitmap：退回只压缩（仍然是本机压好的图，不是原文件）。
    return compressOwnerAvatar(file);
  }
  try {
    const plan = await mountCropper(bitmap);
    if (!plan.ok) return plan;
    return await encodeCroppedAvatar(bitmap, plan);
  } catch {
    return { ok: false, error: '这张图读不出来', hint: '换一张图再试' };
  } finally {
    try { bitmap.close?.(); } catch {}
  }
}

/** 读本机资料；坏记录/没存 → 空资料（页面显示默认「主人」）。 */
export async function loadOwnerProfile() {
  let saved = null;
  try { saved = await db.loadSettings(); } catch { saved = null; }
  const raw = saved && typeof saved === 'object' ? saved.ownerProfile : null;
  const checked = validateOwnerProfile(raw || {});
  return checked.ok ? checked.profile : emptyOwnerProfile();
}

/**
 * 保存本机资料：只合并 ownerProfile，其余本机设置原样保留。
 * @param {object} profile 已校验或原始资料
 * @returns {Promise<{ok:boolean, profile:object, errors:string[]}>}
 */
export async function saveOwnerProfile(profile) {
  const checked = validateOwnerProfile({ ...(profile || {}), updatedAt: Date.now() });
  if (!checked.ok) return checked;
  let saved = {};
  try { saved = await db.loadSettings(); } catch { saved = {}; }
  const base = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  await db.saveSettings({ ...base, ownerProfile: checked.profile });
  return checked;
}
