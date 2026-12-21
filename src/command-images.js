/**
 * @file src/command-images.js
 * @role P57-R14「她能看到自己的作品」：把画画命令产物（`result.artifacts`）里的图片读成
 *       MCP `{type:'image', mimeType, data}` 内容块，并把模型可见正文里的绝对路径洗掉。
 * @exports COMMAND_IMAGE_LIMITS, COMMAND_IMAGE_MIMES, detectCommandImageMime,
 *          paintArtifactsOf, collectCommandImages, sanitizeCommandForModel
 * @depends node:fs, node:path
 * @note 只在 **main** 面接线（`mcp-snowluma-safe.js` 的 `home_command`）；paint/bili 子会话行为不变。
 *       上限：最多 2 张、每张 ≤2MB（超了不缩，直接跳过并写一行说明——不把 2MB+ 的 base64 塞进上下文）。
 *       只读允许的画画根（realpath 必须落在根内）；不返回/不打印绝对路径。
 * @ai 改这里前：① 任何路径都要过 realpath 根守门；② 图片块只能有 mimeType/data，不能带 path/name；
 *     ③ 正文清洗必须在序列化之前做（JSON 里反斜杠会被转义，事后 replace 不可靠）；
 *     ④ 文件不存在/坏图/坏 JSON 一律不抛，只降级成说明。
 */
import fs from 'node:fs';
import path from 'node:path';

export const COMMAND_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
export const COMMAND_IMAGE_LIMITS = Object.freeze({
  maxImages: 2,
  maxBytes: 2 * 1024 * 1024,
});
const MAX_ARTIFACTS = 20;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, error, hint = '') {
  return { ok: false, code, error, hint };
}

/** 图片魔数 → mime（只认 jpg/png/webp；gif 不收，画画产物不会有）。 */
export function detectCommandImageMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return '';
}

/** 命令是不是画画产物、带哪些 artifacts（只取非空字符串，最多 20 个）。 */
export function paintArtifactsOf(command) {
  if (!isPlainObject(command)) return [];
  if (String(command.target ?? '') !== 'paint') return [];
  const raw = isPlainObject(command.result) && Array.isArray(command.result.artifacts)
    ? command.result.artifacts
    : (Array.isArray(command.artifacts) ? command.artifacts : []);
  return raw
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, MAX_ARTIFACTS);
}

/** realpath 后必须落在某个允许根内（含根本身的文件；不允许根 = 根目录）。 */
function realInsideRoots(roots, file) {
  let realFile = '';
  try { realFile = fs.realpathSync(file); } catch { return ''; }
  for (const root of Array.isArray(roots) ? roots : []) {
    const rawRoot = String(root ?? '').trim();
    if (!rawRoot) continue;
    let realRoot = '';
    try { realRoot = fs.realpathSync(rawRoot); } catch { continue; }
    if (realFile === realRoot) continue;
    if (realFile.startsWith(realRoot + path.sep)) return realFile;
  }
  return '';
}

/**
 * 收集画画命令产物里的图片。
 * @param {object} command 命令表里的一条（`home_command status/wait` 返回的 command）
 * @param {{roots?:string[], maxImages?:number, maxBytes?:number}} [options]
 * @returns {{ok:true, images:Array<{type:'image',mimeType:string,data:string}>,
 *   notes:string[], attached:string[], artifactCount:number}|
 *   {ok:false,code:string,error:string,hint:string}}
 */
export function collectCommandImages(command, options = {}) {
  const artifacts = paintArtifactsOf(command);
  if (!artifacts.length) return { ok: true, images: [], notes: [], artifacts: [], attached: [], artifactCount: 0, command };
  const maxImages = Math.max(1, Math.min(4, Math.round(Number(options.maxImages) || COMMAND_IMAGE_LIMITS.maxImages)));
  const maxBytes = Math.max(1024, Math.round(Number(options.maxBytes) || COMMAND_IMAGE_LIMITS.maxBytes));
  const roots = Array.isArray(options.roots) ? options.roots : [];
  if (!roots.length) {
    return fail('PAINT_ROOT_UNAVAILABLE', '找不到画画的成片目录', '检查 data/paint 或画画设置里的成片目录');
  }
  const images = [];
  const notes = [];
  const attached = [];
  for (const artifact of artifacts) {
    if (images.length >= maxImages) {
      notes.push(`（还有 ${artifacts.length - (artifacts.indexOf(artifact))} 张成片没放进上下文：最多 ${maxImages} 张）`);
      break;
    }
    const real = realInsideRoots(roots, artifact);
    if (!real) {
      notes.push('（有一张成片的文件位置不在允许的画画目录里，没有放进上下文）');
      continue;
    }
    let stat = null;
    try { stat = fs.statSync(real); } catch {
      notes.push('（有一张成片不在了，没有放进上下文）');
      continue;
    }
    if (!stat.isFile() || stat.size <= 0) {
      notes.push('（有一张成片不可读，没有放进上下文）');
      continue;
    }
    if (stat.size > maxBytes) {
      notes.push(`（有一张成片太大：${(stat.size / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB，没有放进上下文）`);
      continue;
    }
    let buffer = null;
    try { buffer = fs.readFileSync(real); } catch {
      notes.push('（有一张成片读不出来，没有放进上下文）');
      continue;
    }
    const mime = detectCommandImageMime(buffer);
    if (!mime || !COMMAND_IMAGE_MIMES.includes(mime)) {
      notes.push('（有一张成片的图片格式不对，没有放进上下文）');
      continue;
    }
    images.push({ type: 'image', mimeType: mime, data: buffer.toString('base64') });
    attached.push(artifact);
  }
  return {
    ok: true,
    images,
    notes,
    attached,
    artifactCount: artifacts.length,
  };
}

/**
 * 清洗命令对象里给模型看的 artifacts：**序列化之前**把绝对路径换成「（成片 N）」。
 * 返回新对象，不改入参。
 * @param {object} command
 * @param {{attached?:string[]}} [options] 已作为图片内容给出的 artifacts（正文里注明）
 */
export function sanitizeCommandForModel(command, { attached = [] } = {}) {
  if (!isPlainObject(command)) return command;
  let clone;
  try { clone = JSON.parse(JSON.stringify(command)); } catch { return command; }
  const attachedSet = new Set((Array.isArray(attached) ? attached : []).map(String));
  const replaceList = (list) => (Array.isArray(list) ? list.map((item, index) => {
    const raw = String(item ?? '');
    if (!raw || !path.isAbsolute(raw)) return raw;
    if (attachedSet.has(raw)) return `（成片 ${index + 1}，已作为图片内容给出）`;
    return `（成片 ${index + 1}，没有放进上下文）`;
  }) : list);
  if (isPlainObject(clone.result)) {
    if (Array.isArray(clone.result.artifacts)) clone.result.artifacts = replaceList(clone.result.artifacts);
    if (Array.isArray(clone.result.files)) clone.result.files = replaceList(clone.result.files);
  }
  return clone;
}
