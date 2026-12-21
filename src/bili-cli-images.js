/**
 * @file src/bili-cli-images.js
 * @role B站/视频命令的「回图」规则：从 stdout 里认 SHEET/SUBS/STRIP/FRAME，校验后变成 MCP image 块。
 * @exports IMAGE_LINE_RE, DEFAULT_IMAGE_LIMITS, parseImageLines, isInsideRoots, sniffImage, collectWatchImages
 * @note 这是安全边界的一部分：**只认分影子能写的缓存根内的 jpg/png**，
 *       路径穿越、外部绝对路径、超体积、伪造扩展名全部拒绝；图片数量有上限。
 *       P54-R4：`video ask` 的关键帧是 `FRAME:` 行（写在 `<数据根>/video/qa/`），同一套守门。
 *       纯函数（readFile 可注入），`test-bili-watch-images` / `test-video-qa` 离线钉死。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 看视频/问答命令打印的产物行（bili-watch.mjs / debrief.mjs / video-ask.mjs 依赖这些前缀）。 */
export const IMAGE_LINE_RE = /^(SHEET|SUBS|STRIP|FRAME):\s*(.+?)\s*$/;

/** 单张 1.2MB、最多 2 张（3×3 实测 96–145KB，留足余量）。 */
export const DEFAULT_IMAGE_LIMITS = Object.freeze({ maxImages: 2, maxBytes: 1.2 * 1024 * 1024 });

/** 图片优先级：九宫格 > 问答关键帧 > 字幕条 > 字幕带（同一批帧的字幕带在字幕条存在时是重复信息）。 */
const KIND_RANK = Object.freeze({ SHEET: 0, FRAME: 1, STRIP: 2, SUBS: 3 });

/** 解析产物行；保留出现顺序，同一路径只留第一次。 */
export function parseImageLines(stdout) {
  const out = [];
  const seen = new Set();
  for (const line of String(stdout ?? '').split('\n')) {
    const m = IMAGE_LINE_RE.exec(line.trim());
    if (!m) continue;
    const file = m[2].trim();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    out.push({ kind: m[1], path: file });
  }
  return out;
}

/** 路径必须在任一缓存根之内（Windows 大小写不敏感；带分隔符比较，防 `/shotsx` 这种前缀绕过）。 */
export function isInsideRoots(file, roots = []) {
  let resolved;
  try { resolved = path.resolve(String(file ?? '')); } catch { return false; }
  const target = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  for (const root of roots) {
    if (!root) continue;
    let base;
    try { base = path.resolve(String(root)); } catch { continue; }
    const prefix = process.platform === 'win32' ? base.toLowerCase() : base;
    if (target === prefix) return true;
    if (target.startsWith(prefix.endsWith(path.sep) ? prefix : prefix + path.sep)) return true;
  }
  return false;
}

/** 按魔数认图：JPEG `FF D8 FF` / PNG `89 50 4E 47`；扩展名只是提示。 */
export function sniffImage(buffer) {
  const b = buffer;
  if (!b || b.length < 12) return '';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  return '';
}

/**
 * 从命令输出收集可回给模型的图片。
 *
 * @param {object} opts
 * @param {string} opts.stdout 命令原文（截断前的；debrief 的 SHEET 行在最后）
 * @param {string[]} [opts.roots] 允许的缓存根（主根 + 回退根）
 * @param {string} [opts.root] 单根写法（向后兼容）
 * @param {{maxImages?:number, maxBytes?:number}} [opts.limits]
 * @param {(file:string)=>Buffer} [opts.readFile]
 * @returns {{images:Array<{kind:string,path:string,mimeType:string,bytes:number,data:string}>, notes:string[], rejected:Array<{kind:string,path:string,reason:string}>}}
 */
export function collectWatchImages({
  stdout = '',
  roots = [],
  root = '',
  limits = {},
  readFile = (file) => fs.readFileSync(file),
} = {}) {
  const imageRoots = [...(Array.isArray(roots) ? roots : []), root].filter(Boolean);
  const maxImages = Number(limits.maxImages ?? DEFAULT_IMAGE_LIMITS.maxImages);
  const maxBytes = Number(limits.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes);
  const images = [];
  const notes = [];
  const rejected = [];
  const seenPath = new Set();

  const candidates = parseImageLines(stdout)
    .filter((item) => {
      if (!seenPath.has(item.path)) { seenPath.add(item.path); return true; }
      return false;
    })
    .sort((a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9));

  for (const item of candidates) {
    if (images.length >= maxImages) {
      notes.push(`${item.kind} 未附图：最多 ${maxImages} 张`);
      continue;
    }
    const ext = path.extname(item.path).toLowerCase();
    if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
      rejected.push({ ...item, reason: '只认 jpg/png' });
      continue;
    }
    if (!isInsideRoots(item.path, imageRoots)) {
      rejected.push({ ...item, reason: '不在允许的缓存根内' });
      continue;
    }
    let buffer;
    try { buffer = readFile(item.path); } catch (error) {
      rejected.push({ ...item, reason: `读不到：${String(error?.message ?? error).slice(0, 80)}` });
      continue;
    }
    const mimeType = sniffImage(buffer);
    if (!mimeType) {
      rejected.push({ ...item, reason: '不是真正的 jpg/png（魔数不符）' });
      continue;
    }
    if (buffer.length > maxBytes) {
      rejected.push({ ...item, reason: `太大（${(buffer.length / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB）` });
      continue;
    }
    // 字幕条存在时，字幕带是同一批帧的重复信息 → 跳过并说明。
    if (item.kind === 'SUBS' && images.some((img) => img.kind === 'STRIP')) {
      notes.push('SUBS 未附图：已有更完整的字幕条 STRIP');
      continue;
    }
    images.push({ ...item, mimeType, bytes: buffer.length, data: buffer.toString('base64') });
  }
  return { images, notes, rejected };
}
