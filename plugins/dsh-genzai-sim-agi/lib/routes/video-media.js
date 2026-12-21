/**
 * @file lib/routes/video-media.js
 * @role P54-R7：视频页只读媒体服务（高光片段封面/视频、问答关键帧、回收站里的只读副本）。
 * @exports createVideoMediaHandler, resolveVideoMediaPath, VIDEO_MEDIA_MIME
 * @note 只允许 `<数据根>/video/{clips,qa,trash}` 内的普通文件；拒绝 `..`、绝对路径、白名单根外、
 *       目录/链接越界；不列目录、不回内部绝对路径。错误契约与其它视频接口一致：
 *       `{ok:false,code,error,hint}`；404/403 用同一套。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 媒体扩展名 → mime；不认识的一律 415，不猜。 */
export const VIDEO_MEDIA_MIME = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
});

const ALLOWED_DIRS = Object.freeze(['clips', 'qa', 'trash']);
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function fail(code, error, hint = '', status = 400) {
  return { ok: false, code, error: String(error ?? '').slice(0, 300), hint: String(hint ?? '').slice(0, 300), status };
}

function normCase(file) {
  const resolved = path.resolve(String(file ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 带分隔符比较，防 `/clipsx` 前缀绕过。 */
function isInside(target, root) {
  const base = normCase(root);
  const value = normCase(target);
  if (!base || !value) return false;
  if (value === base) return true;
  return value.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/** clips/qa/trash 三个根的 realpath（不存在的根跳过）。 */
function allowedRealRoots(videoRoot) {
  return ALLOWED_DIRS.map((dir) => {
    try { return fs.realpathSync(path.join(videoRoot, dir)); } catch { return ''; }
  }).filter(Boolean);
}

function insideAllowedRoots(file, videoRoot) {
  return allowedRealRoots(videoRoot).some((root) => isInside(file, root));
}

/**
 * 解析 `?path=`：相对 `<数据根>/video/`，只允许 clips/qa/trash 内的文件。
 * @param {string} dataRoot
 * @param {string} rawPath
 * @returns {{ok:true,file:string,root:string,size:number,mime:string,ext:string,rel:string}
 *          |{ok:false,code:string,error:string,hint:string,status:number}}
 */
export function resolveVideoMediaPath(dataRoot, rawPath) {
  const home = String(dataRoot ?? '').trim();
  if (!home) return fail('VIDEO_MEDIA_ROOT', '没有解析到数据根', '重启 DSH 后重试', 500);
  const videoRoot = path.join(home, 'video');
  const raw = String(rawPath ?? '');
  if (!raw.trim()) return fail('VIDEO_MEDIA_PATH', '缺少 path 参数', '页面会自动拼路径，不要手填');
  if (raw.length > 4096) return fail('VIDEO_MEDIA_PATH', 'path 太长', '页面会自动拼路径，不要手填');
  if (CONTROL_RE.test(raw)) return fail('VIDEO_MEDIA_PATH', 'path 里有控制字符', '页面会自动拼路径，不要手填');
  const text = raw.trim();
  if (/^[a-z]+:\/\//i.test(text)) return fail('VIDEO_MEDIA_PATH', '不接受 URL，只接受文件相对路径', '页面会自动拼路径，不要手填');
  const absolute = path.isAbsolute(text);
  if (absolute || /^[A-Za-z]:/.test(text) || /^[\\/]{2}/.test(text)) {
    return fail('VIDEO_MEDIA_ABSOLUTE', '不接受绝对路径/盘符/UNC', '只接受 <数据根>/video/ 里的相对路径', 403);
  }
  const segments = text.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (!segments.length) return fail('VIDEO_MEDIA_PATH', 'path 是空的', '页面会自动拼路径，不要手填');
  if (segments.includes('..')) return fail('VIDEO_MEDIA_TRAVERSAL', 'path 里不能带 ..', '媒体只能从 data/video/{clips,qa,trash} 里读', 403);
  const top = segments[0];
  if (!ALLOWED_DIRS.includes(top)) {
    return fail('VIDEO_MEDIA_OUTSIDE', '只允许读 video/clips、video/qa、video/trash', '片库元数据/配置/记忆不经过媒体接口', 403);
  }
  const target = path.resolve(videoRoot, ...segments);
  const allowedRoot = path.join(videoRoot, top);
  if (!isInside(target, allowedRoot)) {
    return fail('VIDEO_MEDIA_OUTSIDE', '真实路径不在白名单根内', '媒体只能从 data/video/{clips,qa,trash} 里读', 403);
  }
  const ext = path.extname(target).toLowerCase();
  const mime = VIDEO_MEDIA_MIME[ext];
  if (!mime) return fail('VIDEO_MEDIA_TYPE', `不支持的文件类型：${ext || '无扩展名'}`, '只服务 mp4/webm/mov/jpg/png/webp/gif 等媒体', 415);
  let lstat = null;
  try { lstat = fs.lstatSync(target); } catch {
    return fail('VIDEO_MEDIA_NOT_FOUND', '文件已经不在了', '刷新列表；缓存可能已清理', 404);
  }
  if (lstat.isSymbolicLink()) {
    let real = '';
    try { real = fs.realpathSync(target); } catch {
      return fail('VIDEO_MEDIA_NOT_FOUND', '链接目标不存在', '刷新列表后重试', 404);
    }
    if (!insideAllowedRoots(real, videoRoot)) {
      return fail('VIDEO_MEDIA_LINK_OUTSIDE', '符号链接指向白名单根之外', '把文件放回 data/video/{clips,qa,trash} 再试', 403);
    }
    return finishResolve(real, videoRoot, top, ext, mime, segments);
  }
  if (!lstat.isFile()) return fail('VIDEO_MEDIA_NOT_FILE', '目标不是普通文件', '媒体接口不列目录', 404);
  return finishResolve(target, videoRoot, top, ext, mime, segments);
}

function finishResolve(target, videoRoot, top, ext, mime, segments) {
  let realFile = '';
  try { realFile = fs.realpathSync(target); } catch {
    return fail('VIDEO_MEDIA_NOT_FOUND', '文件已经不在了', '刷新列表；缓存可能已清理', 404);
  }
  if (!insideAllowedRoots(realFile, videoRoot)) {
    return fail('VIDEO_MEDIA_OUTSIDE', '真实路径不在白名单根内', '媒体只能从 data/video/{clips,qa,trash} 里读', 403);
  }
  let stat = null;
  try { stat = fs.statSync(realFile); } catch {
    return fail('VIDEO_MEDIA_NOT_FOUND', '文件已经不在了', '刷新列表；缓存可能已清理', 404);
  }
  if (!stat.isFile()) return fail('VIDEO_MEDIA_NOT_FILE', '目标不是普通文件', '媒体接口不列目录', 404);
  if (stat.size > MAX_MEDIA_BYTES) {
    return fail('VIDEO_MEDIA_TOO_LARGE', `文件 ${(stat.size / 1024 / 1024).toFixed(1)}MB 超过 ${MAX_MEDIA_BYTES / 1024 / 1024}MB`, '先压缩或切短再放入', 413);
  }
  return {
    ok: true,
    file: realFile,
    root: path.join(videoRoot, top),
    size: stat.size,
    mime,
    ext,
    rel: segments.join('/'),
  };
}

/**
 * @param {{json:Function, dataRoot:string, pluginLog?:Function}} deps
 */
export function createVideoMediaHandler({ json, dataRoot, pluginLog = () => {} } = {}) {
  if (typeof json !== 'function') throw new Error('createVideoMediaHandler: 缺少 json');

  return async function videoMediaHandler(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, code: 'VIDEO_MEDIA_METHOD', error: '媒体服务只支持 GET/HEAD' });
      return;
    }
    const resolved = resolveVideoMediaPath(dataRoot, url?.searchParams?.get('path'));
    if (!resolved.ok) {
      if (resolved.status === 403) {
        pluginLog(`[video-media] 拒绝越界读取：${String(url?.searchParams?.get('path') ?? '').slice(0, 160)}`);
      }
      json(res, resolved.status || 400, {
        ok: false, code: resolved.code, error: resolved.error, hint: resolved.hint,
      });
      return;
    }
    let stream = null;
    try {
      res.writeHead(200, {
        'Content-Type': resolved.mime,
        'Content-Length': String(resolved.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      stream = fs.createReadStream(resolved.file);
    } catch (error) {
      pluginLog(`[video-media] 响应失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
      return;
    }
    stream.on('error', (error) => {
      pluginLog(`[video-media] 读文件失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
    });
    stream.pipe(res);
  };
}
