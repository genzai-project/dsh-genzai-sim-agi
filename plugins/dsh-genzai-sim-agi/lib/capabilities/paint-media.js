/**
 * @file lib/capabilities/paint-media.js
 * @role P76-S6 R17/R20 画画的受控输入解析与统一作品库只读视图。
 * @exports resolvePaintInput, listUnifiedWorks, unifiedWorksView, PAINT_IMAGE_EXTENSIONS
 * @note 输入只接受 mediaRef（统一媒体索引）或受控本地媒体根内的 path；不接受外网 URL（本地画画不出网）。
 *       统一作品库 = <DATA_HOME>/capabilities/media/index.json 的只读视图（本地 ComfyUI / DSH / 云端适配器产物都在此登记），
 *       不重写旧 <DATA_HOME>/paint/ 作品文件；旧作品库索引保持原样。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readMediaIndex, resolveMediaRef, validateRawPathShape, allowedMediaRoots, domainError } from './audio-media.js';

export const PAINT_IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
const MAX_INPUT_BYTES = 16 * 1024 * 1024;

function realOrNull(p) { try { return fs.realpathSync.native(p); } catch { return null; } }
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 解析画画输入（参考图/首帧/尾帧）。只做路径安全与存在性/大小校验，图像内容由既有 paint 服务再验。
 * @returns {{ok:true, absPath:string, ext:string, bytes:number, source:string}|{ok:false, error:object}}
 */
export function resolvePaintInput({ input, dataHome, workspaceRoot } = {}) {
  const bad = (why, hint) => ({ ok: false, error: domainError('CAPABILITY_MEDIA_INVALID', `媒体输入不合法：${why}`, hint || '换受控引用（mediaRef），或把文件放进 data/paint、data/capabilities/media、工作区 materials/renders/generate 后再传 path') });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad('必须是对象');
  if (input.kind === 'url') return bad('本地画画不读取外网 URL（不下载、不出网）', '先把图片放到受控本地媒体根再以 mediaRef/path 传入');
  if (input.kind === 'mediaRef') {
    const r = resolveMediaRef({ id: input.id, dataHome, workspaceRoot, maxBytes: MAX_INPUT_BYTES });
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, absPath: r.absPath, ext: r.ext, bytes: r.bytes, source: `media:${r.mediaId}` };
  }
  if (input.kind === 'path') {
    const shape = validateRawPathShape(input.path);
    if (!shape.ok) return bad(shape.why);
    const ws = realOrNull(workspaceRoot) || path.resolve(String(workspaceRoot || ''));
    const candidate = path.isAbsolute(shape.path) ? shape.path : path.resolve(ws, shape.path);
    const real = realOrNull(candidate);
    if (!real) return bad('文件不存在或不可读');
    const roots = allowedMediaRoots({ dataHome, workspaceRoot });
    if (!roots.some((root) => isInside(root.root, real))) return bad('路径越界（不在允许的媒体根内）');
    let st; try { st = fs.statSync(real); } catch { return bad('文件不可读'); }
    if (!st.isFile()) return bad('不是普通文件');
    if (st.size > MAX_INPUT_BYTES) return bad(`文件过大（${(st.size / 1048576).toFixed(1)}MB > 16MB）`);
    const ext = path.extname(real).toLowerCase();
    return { ok: true, absPath: real, ext, bytes: st.size, source: `path:${path.basename(real)}` };
  }
  return bad('kind 必须是 mediaRef/path');
}

/**
 * 统一作品库只读视图：能力产物索引中 kind 为 image/video 的条目（新→旧）。
 * @param {{dataHome:string, kind?:string, adapter?:string, limit?:number}} opts
 */
export function listUnifiedWorks({ dataHome, kind = '', adapter = '', limit = 50 } = {}) {
  const index = readMediaIndex(dataHome);
  const wantKind = ['image', 'video'].includes(kind) ? kind : '';
  const wantAdapter = String(adapter || '').trim();
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const items = [];
  for (const [mediaId, item] of Object.entries(index.items || {})) {
    if (!item || typeof item !== 'object') continue;
    if (!['image', 'video'].includes(item.kind)) continue;
    if (wantKind && item.kind !== wantKind) continue;
    const prov = item.provenance && typeof item.provenance === 'object' ? item.provenance : {};
    const src = String(item.source || prov.adapter || '');
    if (wantAdapter && src !== wantAdapter) continue;
    items.push({
      mediaId, kind: item.kind, mime: String(item.mime || ''), bytes: Number(item.bytes) || 0,
      ...(Number(item.width) > 0 ? { width: Number(item.width) } : {}),
      ...(Number(item.height) > 0 ? { height: Number(item.height) } : {}),
      ...(Number(item.durationMs) > 0 ? { durationMs: Number(item.durationMs) } : {}),
      createdAt: String(item.createdAt || ''),
      adapter: String(prov.adapter || src), model: String(prov.model || ''), taskId: String(prov.taskId || ''),
      source: src, originTaskId: String(item.originTaskId || ''),
      sha256: String(item.sha256 || ''),
    });
  }
  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { ok: true, total: items.length, items: items.slice(0, max) };
}

export function unifiedWorksView({ dataHome, kind, limit } = {}) {
  try { return listUnifiedWorks({ dataHome, kind, limit }); } catch { return { ok: false, total: 0, items: [] }; }
}
