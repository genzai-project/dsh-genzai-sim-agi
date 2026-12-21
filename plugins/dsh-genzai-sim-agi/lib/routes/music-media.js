/**
 * @file lib/routes/music-media.js
 * @role P54-R11 音乐 TTS 只读媒体：`GET /music/media?path=tts/<hash>.wav`，只允许音乐根 `tts/`。
 * @exports createMusicMediaHandler, resolveMusicMediaPath, MUSIC_MEDIA_MIME
 * @note 不复用 `/video/media`（那个只开 data/video/{clips,qa,trash}，不能为了 TTS 把音乐根全开）。
 *       拒绝 `..`、绝对路径、盘符、UNC、非 tts 目录、非 wav；不列目录、不返回内部路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { musicRoot } from '../../tools/lib/video/store.mjs';

export const MUSIC_MEDIA_MIME = Object.freeze({ '.wav': 'audio/wav' });
const MAX_BYTES = 50 * 1024 * 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function fail(code, error, hint = '', status = 400) {
  return { ok: false, code, error: String(error ?? '').slice(0, 300), hint: String(hint ?? '').slice(0, 300), status };
}

function norm(file) {
  const resolved = path.resolve(String(file ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function inside(target, root) {
  const base = norm(root);
  const value = norm(target);
  if (!base || !value) return false;
  return value === base || value.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/**
 * @param {{musicRootDir?:string, rawPath?:string}} opts
 * @returns {{ok:true,file:string,size:number,mime:string,rel:string}|{ok:false,code:string,error:string,hint:string,status:number}}
 */
export function resolveMusicMediaPath({ musicRootDir = '', rawPath = '' } = {}) {
  const root = String(musicRootDir || '').trim();
  if (!root) return fail('MUSIC_MEDIA_ROOT', '没有解析到音乐根', '重启 DSH 后重试', 500);
  const raw = String(rawPath ?? '');
  if (!raw.trim()) return fail('MUSIC_MEDIA_PATH', '缺少 path 参数', '页面会自动拼路径，不要手填');
  if (raw.length > 4096) return fail('MUSIC_MEDIA_PATH', 'path 太长', '页面会自动拼路径，不要手填');
  if (CONTROL_RE.test(raw)) return fail('MUSIC_MEDIA_PATH', 'path 里有控制字符', '页面会自动拼路径，不要手填');
  const text = raw.trim();
  if (/^[a-z]+:\/\//i.test(text)) return fail('MUSIC_MEDIA_PATH', '不接受 URL，只接受文件相对路径', '页面会自动拼路径，不要手填');
  if (path.isAbsolute(text) || /^[A-Za-z]:/.test(text) || /^[\\/]{2}/.test(text)) {
    return fail('MUSIC_MEDIA_ABSOLUTE', '不接受绝对路径/盘符/UNC', '只接受音乐根 tts/ 里的相对路径', 403);
  }
  const segments = text.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (!segments.length) return fail('MUSIC_MEDIA_PATH', 'path 是空的', '页面会自动拼路径，不要手填');
  if (segments.includes('..')) return fail('MUSIC_MEDIA_TRAVERSAL', 'path 里不能带 ..', 'TTS 缓存只能从音乐根 tts/ 里读', 403);
  if (segments[0] !== 'tts' || segments.length < 2) {
    return fail('MUSIC_MEDIA_OUTSIDE', '只允许读音乐根 tts/ 下的 wav', '笔记/标签/配置不经过媒体接口', 403);
  }
  const ttsRoot = path.join(root, 'tts');
  const target = path.resolve(root, ...segments);
  if (!inside(target, ttsRoot)) return fail('MUSIC_MEDIA_OUTSIDE', '真实路径不在 tts 根内', 'TTS 缓存只能从音乐根 tts/ 里读', 403);
  const ext = path.extname(target).toLowerCase();
  const mime = MUSIC_MEDIA_MIME[ext];
  if (!mime) return fail('MUSIC_MEDIA_TYPE', `只服务 wav（收到 ${ext || '无扩展名'}）`, '念笔记生成的音频是 wav', 415);
  let lstat = null;
  try { lstat = fs.lstatSync(target); } catch {
    return fail('MUSIC_MEDIA_NOT_FOUND', '文件已经不在了', '刷新后重新念一次', 404);
  }
  if (!lstat.isFile()) return fail('MUSIC_MEDIA_NOT_FILE', '目标不是普通文件', '媒体接口不列目录', 404);
  let real = '';
  try { real = fs.realpathSync(target); } catch { return fail('MUSIC_MEDIA_NOT_FOUND', '文件已经不在了', '刷新后重新念一次', 404); }
  if (!inside(real, ttsRoot)) return fail('MUSIC_MEDIA_OUTSIDE', '真实路径不在 tts 根内', 'TTS 缓存只能从音乐根 tts/ 里读', 403);
  let stat = null;
  try { stat = fs.statSync(real); } catch { return fail('MUSIC_MEDIA_NOT_FOUND', '文件已经不在了', '刷新后重新念一次', 404); }
  if (!stat.isFile()) return fail('MUSIC_MEDIA_NOT_FILE', '目标不是普通文件', '媒体接口不列目录', 404);
  if (stat.size > MAX_BYTES) return fail('MUSIC_MEDIA_TOO_LARGE', `文件 ${(stat.size / 1024 / 1024).toFixed(1)}MB 超过 50MB`, '先截短再念', 413);
  return { ok: true, file: real, size: stat.size, mime, rel: segments.join('/') };
}

/**
 * @param {{json:Function, pluginLog?:Function, musicRootDir?:string}} deps
 */
export function createMusicMediaHandler({ json, pluginLog = () => {}, musicRootDir = '' } = {}) {
  if (typeof json !== 'function') throw new Error('createMusicMediaHandler: 缺少 json');
  const rootNow = () => String(musicRootDir || musicRoot());
  return async function musicMediaHandler(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, code: 'MUSIC_MEDIA_METHOD', error: '媒体服务只支持 GET/HEAD' });
      return;
    }
    const resolved = resolveMusicMediaPath({ musicRootDir: rootNow(), rawPath: url?.searchParams?.get('path') });
    if (!resolved.ok) {
      if (resolved.status === 403) {
        pluginLog(`[music-media] 拒绝越界读取：${String(url?.searchParams?.get('path') ?? '').slice(0, 160)}`);
      }
      json(res, resolved.status || 400, { ok: false, code: resolved.code, error: resolved.error, hint: resolved.hint });
      return;
    }
    let stream = null;
    try {
      res.writeHead(200, {
        'Content-Type': resolved.mime,
        'Content-Length': String(resolved.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'none',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      stream = fs.createReadStream(resolved.file);
    } catch (error) {
      pluginLog(`[music-media] 响应失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
      return;
    }
    stream.on('error', (error) => {
      pluginLog(`[music-media] 读文件失败：${String(error?.message ?? error).slice(0, 160)}`);
      try { res.destroy?.(error); } catch {}
    });
    stream.pipe(res);
  };
}
