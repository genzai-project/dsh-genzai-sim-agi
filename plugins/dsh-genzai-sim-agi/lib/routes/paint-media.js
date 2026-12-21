/**
 * @file lib/routes/paint-media.js
 * @role 画画文件服务（P43-R6）：`GET /api/paint/media?id=…&variant=thumb|full`
 * @exports parseByteRange, createPaintMediaHandler
 * @note 控制台会话鉴权由 `route()` 统一把关（DSH connection + 本机回环）；这里只按 id 查库、
 *       再做一次 realpath/根目录守卫；只服务成片/参考图/缩略图根，不服务 data/ 配置/密钥。
 *       视频/音频支持 Range（206），图片也兼容；不支持 HTML/SVG 内联。
 */
import fs from 'node:fs';

/**
 * 解析单个 `bytes=` Range。
 * @returns {{ok:true,range:null}|{ok:true,range:{start:number,end:number,length:number}}|{ok:false,status:number,error:string}}
 */
export function parseByteRange(header, total) {
  const text = String(header ?? '').trim();
  const size = Math.max(0, Math.round(Number(total) || 0));
  if (!text) return { ok: true, range: null };
  const m = /^bytes=(\d*)-(\d*)$/.exec(text);
  if (!m) return { ok: false, status: 416, error: 'Range 只支持单个 bytes=start-end' };
  if (!size) return { ok: false, status: 416, error: '文件是空的，不能分段' };
  const startRaw = m[1];
  const endRaw = m[2];
  if (startRaw === '' && endRaw === '') return { ok: false, status: 416, error: 'Range 没有起止' };
  let start;
  let end;
  if (startRaw === '') {
    const suffix = Math.max(0, Number(endRaw) || 0);
    if (!suffix) return { ok: false, status: 416, error: 'Range 后缀为 0' };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw) || 0;
    if (start >= size) return { ok: false, status: 416, error: 'Range 起点超出文件大小' };
    end = endRaw === '' ? size - 1 : Math.min(size - 1, Number(endRaw) || 0);
    if (end < start) return { ok: false, status: 416, error: 'Range 终点小于起点' };
  }
  return { ok: true, range: { start, end, length: end - start + 1 } };
}

/**
 * @param {{library:{resolveMedia:Function}, json:Function, pluginLog?:Function}} deps
 */
export function createPaintMediaHandler({ library, json, pluginLog = () => {} } = {}) {
  if (!library || typeof library.resolveMedia !== 'function') {
    throw new Error('createPaintMediaHandler: 缺少作品库服务');
  }
  if (typeof json !== 'function') throw new Error('createPaintMediaHandler: 缺少 json');

  function fail(res, status, code, error, hint = '') {
    json(res, status, { ok: false, code, error, ...(hint ? { hint } : {}) });
  }

  return async function paintMediaHandler(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fail(res, 405, 'PAINT_MEDIA_METHOD', '文件服务只支持 GET/HEAD');
      return;
    }
    const id = String(url?.searchParams?.get('id') ?? '').trim();
    const variant = String(url?.searchParams?.get('variant') ?? '').trim() === 'thumb' ? 'thumb' : 'full';
    let resolved;
    try {
      resolved = library.resolveMedia(id, variant);
    } catch (error) {
      pluginLog(`[paint] 媒体解析失败：${String(error?.message ?? error).slice(0, 160)}`);
      fail(res, 500, 'PAINT_MEDIA_FAILED', '媒体解析失败', '刷新作品库再看');
      return;
    }
    if (!resolved?.ok) {
      const status = resolved?.code === 'PAINT_MEDIA_OUTSIDE' ? 403 : 404;
      fail(res, status, resolved?.code || 'PAINT_MEDIA_NOT_FOUND', resolved?.error || '找不到媒体', resolved?.hint || '');
      return;
    }
    let stat;
    try { stat = fs.statSync(resolved.file); } catch {
      fail(res, 404, 'PAINT_MEDIA_GONE', '文件已经不在了', '重建作品库索引');
      return;
    }
    if (!stat.isFile()) {
      fail(res, 404, 'PAINT_MEDIA_NOT_FILE', '目标不是文件');
      return;
    }
    const total = stat.size;
    const parsed = parseByteRange(req.headers?.range, total);
    if (!parsed.ok) {
      try { res.writeHead(parsed.status || 416, { 'Content-Range': `bytes */${total}` }); res.end(); } catch {}
      return;
    }
    const headers = {
      'Content-Type': resolved.mime || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(parsed.range ? parsed.range.length : total),
      'Cache-Control': variant === 'thumb' ? 'private, max-age=86400' : 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    };
    if (parsed.range) headers['Content-Range'] = `bytes ${parsed.range.start}-${parsed.range.end}/${total}`;
    try { res.writeHead(parsed.range ? 206 : 200, headers); } catch (error) {
      pluginLog(`[paint] 媒体响应头失败：${String(error?.message ?? error).slice(0, 120)}`);
      return;
    }
    if (req.method === 'HEAD') {
      try { res.end(); } catch {}
      return;
    }
    const stream = fs.createReadStream(resolved.file, parsed.range
      ? { start: parsed.range.start, end: parsed.range.end }
      : undefined);
    stream.on('error', (error) => {
      pluginLog(`[paint] 媒体读取失败：${String(error?.message ?? error).slice(0, 120)}`);
      try { res.destroy?.(error); } catch {}
    });
    stream.pipe(res);
  };
}
