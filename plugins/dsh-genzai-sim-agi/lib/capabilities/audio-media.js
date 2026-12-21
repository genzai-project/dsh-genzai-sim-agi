/**
 * @file lib/capabilities/audio-media.js
 * @role P76-S4 听音的受控媒体层：MediaInput 解析（白名单根/拒绝越界/不跟去根外）、受控 MediaRef 索引与产物落盘、中文错误码统一。
 * @exports AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, UNSUPPORTED_EXTENSIONS, domainError, resolveControlledMedia, resolveMediaRef, storeArtifact, sniffExtension, mimeForExt, withTempDir
 * @note 只读校验 + 把受控输入复制/抽取到调用方给的临时目录或 <DATA_HOME>/capabilities/media/；绝不接受任意路径、UNC、设备路径、ADS、..。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';

export const AUDIO_EXTENSIONS = Object.freeze(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.webm', '.amr']);
export const VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.mov', '.mkv', '.avi', '.flv', '.ts', '.wmv', '.3gp', '.m4v', '.mpeg', '.mpg', '.webm']);
export const UNSUPPORTED_EXTENSIONS = Object.freeze({
  '.silk': '微信 .silk 语音当前没有可用解码器（ffmpeg 无 libsilk）；请先用原渠道/转码工具转成 wav/mp3/amr 后再听音',
  '.qsv': '暂不支持该视频封装格式；可先用 ffmpeg 转成 mp4/mkv',
  '.rmvb': '暂不支持该视频封装格式；可先用 ffmpeg 转成 mp4/mkv',
  '.heic': '暂不支持该图片格式（听音只接音频/视频）',
});
export const DEFAULT_MAX_MEDIA_BYTES = 500 * 1024 * 1024;

export function domainError(code, message = '', hint = '', details = undefined) {
  const error = new Error(message || code);
  error.code = code;
  error.__capability = true;
  if (hint) error.hint = hint;
  if (details && typeof details === 'object') error.details = details;
  return error;
}

export function mimeForExt(ext) {
  const map = {
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
    '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.amr': 'audio/amr', '.webm': 'audio/webm',
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo', '.flv': 'video/x-flv', '.ts': 'video/mp2t', '.wmv': 'video/x-ms-wmv', '.3gp': 'video/3gpp',
    '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
  };
  return map[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function realOrNull(p) {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

/**
 * 计算允许的受控媒体根（真实路径）。不存在/不可读的根忽略；根目录本身不因不存在而创建。
 * @param {{dataHome:string, workspaceRoot:string}} opts
 */
export function allowedMediaRoots({ dataHome, workspaceRoot }) {
  const out = [];
  const add = (p, label) => {
    const real = realOrNull(p);
    if (real) out.push({ root: real, label });
  };
  const homeReal = realOrNull(dataHome) || path.resolve(String(dataHome || ''));
  for (const dir of ['video', 'music', 'paint', 'wechat', 'capabilities/media']) {
    add(path.join(homeReal, dir), `data/${dir}`);
  }
  const ws = realOrNull(workspaceRoot) || path.resolve(String(workspaceRoot || ''));
  for (const dir of ['materials', 'renders', 'generate']) add(path.join(ws, dir), `workspace/${dir}`);
  // 去重（capabilities 与 capabilities/media 可能同时存在；保留更具体的标签）
  const seen = new Map();
  for (const item of out) if (!seen.has(item.root)) seen.set(item.root, item);
  return [...seen.values()];
}

/** 校验原始路径字符串形状：拒绝 NUL、UNC、设备路径、盘符相对、ADS、.. 段。 */
export function validateRawPathShape(raw) {
  if (typeof raw !== 'string') return { ok: false, why: 'path 必须是字符串' };
  const p = raw.trim();
  if (!p || p.length > 1024) return { ok: false, why: 'path 必须是非空字符串（≤1024）' };
  if (p.includes('\0')) return { ok: false, why: 'path 含控制字符' };
  if (/^[\\/]{2}/.test(p)) return { ok: false, why: '不接受 UNC/网络路径' };
  if (/^\\\\[?.]\\/.test(p) || /^[\\/]{2}[?.][\\/]/.test(p)) return { ok: false, why: '不接受设备路径' };
  if (p.split(/[\\/]+/).some((seg) => seg === '..')) return { ok: false, why: 'path 不接受 .. 越界段' };
  // Windows 盘符后必须是绝对分隔；拒绝 "C:file" 盘符相对；拒绝 ADS（冒号出现在盘符与首分隔之后）
  const drive = /^([A-Za-z]):[\\/]/.exec(p);
  if (drive) {
    if (p.indexOf(':', 2) !== -1) return { ok: false, why: 'path 不接受冒号/备用数据流' };
  } else if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p)) {
    return { ok: false, why: 'path 形状不合法' };
  }
  return { ok: true, path: p };
}

/**
 * 解析用户给的 path/url/mediaRef 为受控本地文件。
 * @param {{input:object, dataHome:string, workspaceRoot:string, maxBytes?:number, env?:object}} opts
 * @returns {{ok:true, absPath:string, ext:string, mime:string, kind:'audio'|'video', bytes:number, sourceRef:string, cleanedInput:object}|{ok:false, error:object}}
 */
export function resolveControlledMedia({ input, dataHome, workspaceRoot, maxBytes = DEFAULT_MAX_MEDIA_BYTES } = {}) {
  const bad = (why, hint) => ({ ok: false, error: domainError('CAPABILITY_MEDIA_INVALID', `媒体输入不合法：${why}`, hint || '换受控引用，或把文件放进 data/{video,music,paint,wechat}/、data/capabilities/media/、工作区 materials/renders/generate/') });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad('input 必须是对象');
  const kind = input.kind;
  if (kind === 'url') {
    return bad('本地听音不读取外网 URL（不下载、不出网）', '先把受控文件放到本地媒体根再以 path/mediaRef 传入');
  }
  if (kind === 'mediaRef') {
    const r = resolveMediaRef({ id: input.id, dataHome, workspaceRoot, maxBytes });
    if (!r.ok) return r;
    return { ok: true, absPath: r.absPath, ext: r.ext, mime: r.mime, kind: r.kind, bytes: r.bytes, sourceRef: r.mediaId, cleanedInput: { kind: 'mediaRef', id: r.mediaId } };
  }
  if (kind !== 'path') return bad('kind 必须是 mediaRef/path/url');
  const shape = validateRawPathShape(input.path);
  if (!shape.ok) return bad(shape.why);
  const ws = realOrNull(workspaceRoot) || path.resolve(String(workspaceRoot || ''));
  const candidate = path.isAbsolute(shape.path) ? shape.path : path.resolve(ws, shape.path);
  const real = realOrNull(candidate);
  if (!real) return bad('文件不存在或不可读', '确认文件在允许的媒体根内');
  const roots = allowedMediaRoots({ dataHome, workspaceRoot });
  const hit = roots.find((r) => isInside(r.root, real));
  if (!hit) return bad('路径越界（不在允许的媒体根内）', '只允许 data/{video,music,paint,wechat,capabilities/media}/ 或工作区 materials/renders/generate/ 内的真实文件');
  let st;
  try { st = fs.statSync(real); } catch { return bad('文件不可读'); }
  if (!st.isFile()) return bad('不是普通文件');
  const ext = path.extname(real).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_EXTENSIONS, ext)) return bad(`不支持的格式 ${ext}：${UNSUPPORTED_EXTENSIONS[ext]}`, UNSUPPORTED_EXTENSIONS[ext]);
  if (![...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS].includes(ext)) return bad(`不支持的格式 ${ext || '(无扩展名)'}`, '支持 wav/mp3/m4a/aac/flac/ogg/opus/amr 与 mp4/mov/mkv/avi/flv/ts/wmv/3gp 等');
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_MAX_MEDIA_BYTES;
  if (st.size > limit) return bad(`文件过大（${(st.size / 1048576).toFixed(1)}MB > ${(limit / 1048576).toFixed(0)}MB 上限）`, '截取更短的片段或压缩后再试');
  const mediaKind = VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'audio';
  return { ok: true, absPath: real, ext, mime: mimeForExt(ext), kind: mediaKind, bytes: st.size, sourceRef: `path:${path.basename(real)}`, cleanedInput: { kind: 'path', path: input.path } };
}

/** 受控 MediaRef 索引文件：<DATA_HOME>/capabilities/media/index.json。仅本模块读写。 */
export function mediaIndexFile(dataHome) {
  return path.join(String(dataHome || ''), 'capabilities', 'media', 'index.json');
}

export function readMediaIndex(dataHome) {
  try {
    const raw = JSON.parse(fs.readFileSync(mediaIndexFile(dataHome), 'utf8'));
    if (raw && raw.schemaVersion === 1 && raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) return raw;
  } catch { /* 无索引或损坏都按空索引（不会新建坏记录） */ }
  return { schemaVersion: 1, items: {} };
}

export function resolveMediaRef({ id, dataHome, workspaceRoot, maxBytes = DEFAULT_MAX_MEDIA_BYTES } = {}) {
  const bad = (why) => ({ ok: false, error: domainError('CAPABILITY_MEDIA_INVALID', `媒体引用不合法：${why}`, '只接受能力产物/渠道受控来料登记过的 mediaId；不要自己编造') });
  if (typeof id !== 'string' || !/^med_[A-Za-z0-9_-]{4,64}$/.test(id)) return bad('mediaId 形状不合法');
  const index = readMediaIndex(dataHome);
  const item = index.items[id];
  if (!item || typeof item.path !== 'string') return bad('mediaId 未登记或已过期');
  const real = realOrNull(item.path);
  if (!real) return bad('引用的文件不存在');
  const roots = allowedMediaRoots({ dataHome, workspaceRoot });
  const hit = roots.find((r) => isInside(r.root, real));
  if (!hit) return bad('引用路径越界');
  let st;
  try { st = fs.statSync(real); } catch { return bad('引用的文件不可读'); }
  if (!st.isFile()) return bad('引用的不是普通文件');
  if (st.size > maxBytes) return bad('引用的文件过大');
  const ext = path.extname(real).toLowerCase();
  const mediaKind = VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'audio';
  return { ok: true, absPath: real, ext, mime: mimeForExt(ext), kind: mediaKind, bytes: st.size, mediaId: id };
}

function sha256File(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally { try { fs.closeSync(fd); } catch {} }
  return hash.digest('hex');
}

/** 原子写 JSON（同目录 tmp + rename）。 */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 把适配器产物（抽出的音轨/分离出的 stem/画画的图与视频）落到 <DATA_HOME>/capabilities/media/<YYYYMM>/ 并登记索引，返回 MediaRef。
 * P76-S6：新增可选字段（全部追加、不传时输出形状与旧版一致）：width/height（像素）、source/originTaskId（统一作品库溯源：
 * 能力适配器 id 与上游任务号，如旧画画 jobId / DSH 视频 task_id）、sourcePath（仅内部索引留存的上游文件位置说明）。
 * @param {{dataHome:string, workspaceRoot:string, srcPath:string, kind:'audio'|'video'|'image'|'file', mime:string, ext?:string, durationMs?:number, width?:number, height?:number, source?:string, originTaskId?:string, provenance?:object, prefix?:string, now?:Function}} opts
 */
export function storeArtifact({ dataHome, workspaceRoot, srcPath, kind = 'audio', mime = 'audio/wav', ext = '', durationMs, width, height, source = '', originTaskId = '', provenance = {}, prefix = 'hear', now = Date.now } = {}) {
  const when = new Date(Number(now()) || Date.now());
  if (Number.isNaN(when.getTime())) throw domainError('CAPABILITY_INTERNAL', '产物时间戳不合法');
  const yyyymm = `${when.getUTCFullYear()}${String(when.getUTCMonth() + 1).padStart(2, '0')}`;
  const mediaDir = path.join(String(dataHome || ''), 'capabilities', 'media', yyyymm);
  fs.mkdirSync(mediaDir, { recursive: true });
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(String(ext || '').toLowerCase()) ? String(ext).toLowerCase() : '.bin';
  const mediaId = `med_${randomBytes(10).toString('hex')}`;
  const dest = path.join(mediaDir, `${prefix}-${mediaId}${safeExt}`);
  fs.copyFileSync(srcPath, dest);
  const bytes = fs.statSync(dest).size;
  const sha256 = sha256File(dest);
  const w = Math.round(Number(width) || 0); const h = Math.round(Number(height) || 0);
  const ref = {
    mediaId, kind, mime, bytes, sha256,
    ...(Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? { durationMs: Math.round(Number(durationMs)) } : {}),
    ...(w > 0 && h > 0 ? { width: w, height: h } : {}),
    path: dest,
    provenance: { adapter: String(provenance.adapter || ''), model: String(provenance.model || ''), taskId: String(provenance.taskId || '') },
  };
  const index = readMediaIndex(dataHome);
  index.items[mediaId] = {
    ...ref, createdAt: when.toISOString(),
    ...(source ? { source: String(source).slice(0, 80) } : {}),
    ...(originTaskId ? { originTaskId: String(originTaskId).slice(0, 120) } : {}),
  };
  writeJsonAtomic(mediaIndexFile(dataHome), index);
  void workspaceRoot;
  return ref;
}

/** 在 $env:TEMP\genzai-* 下创建临时目录并保证清理；断言目录名前缀，绝不删任意路径。 */
export async function withTempDir({ prefix = 'genzai-hear-', baseDir = '' } = {}, fn) {
  const base = path.resolve(String(baseDir || os.tmpdir()));
  const dir = fs.mkdtempSync(path.join(base, `${prefix}`));
  const resolved = path.resolve(dir);
  if (!path.basename(resolved).startsWith('genzai-')) throw new Error('临时目录越界');
  try {
    return await fn(resolved);
  } finally {
    try {
      if (path.resolve(resolved) === resolved && path.basename(resolved).startsWith('genzai-')) fs.rmSync(resolved, { recursive: true, force: true });
    } catch { /* 清理失败不影响结果 */ }
  }
}
