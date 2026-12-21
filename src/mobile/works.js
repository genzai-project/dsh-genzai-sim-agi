/**
 * @file src/mobile/works.js
 * @role P57-R10 手机端「作品」只读归一：画画库 / 视频高光片段 / 音乐笔记 → 统一条目；
 *       媒体字节只按服务端生成的 opaque id 取，调用方永远拿不到绝对路径。
 * @exports WORKS_MEDIA_EXTS, WORKS_MEDIA_MIMES, WORKS_MAX_BYTES, createWorksReader
 * @depends node:fs/node:path/node:crypto
 * @note 源不存在/坏 JSON/坏条目一律跳过，不抛错、不回路径。
 *       媒体只放行：① 已登记条目；② 真实文件（非符号链接）；③ realpath 在允许根内；
 *       ④ 扩展名白名单；⑤ 大小上限。列表/解析都在内存里做完，不写数据目录。
 * @ai 改这里前：① 绝不把 file/path 放进返回值给手机；② 新增根必须显式传进 paintRoots/videoRoot；
 *     ③ 大小上限与 mobile/client-core.js 的 WORKS_MAX_BYTES 保持一致（test-mobile-works 会钉）；
 *     ④ 不读 data/mobile、不读配置密钥。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 扩展名 → 类型；只认手机端能安全解码/播放的白名单。 */
export const WORKS_MEDIA_EXTS = Object.freeze({
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  mp4: 'video', webm: 'video',
  mp3: 'music', wav: 'music', m4a: 'music',
});

export const WORKS_MEDIA_MIMES = Object.freeze([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/wav', 'audio/mp4',
]);

const MIME_BY_EXT = Object.freeze({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
});

/** 手机端一次能解密的媒体上限（R12 会把图片另算；这里只守作品媒体）。 */
export const WORKS_MAX_BYTES = 32 * 1024 * 1024;

const MAX_LIBRARY_BYTES = 4 * 1024 * 1024;
const MAX_CLIP_META_BYTES = 64 * 1024;
const MAX_PAINT_ITEMS = 2000;
const MAX_MUSIC_NOTES = 500;
const ID_RE = /^(?:p|v|vc|mu)_[0-9a-f]{20}$/;

function text(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''));
  return m ? m[1].toLowerCase() : '';
}

function typeOfExt(ext) {
  return WORKS_MEDIA_EXTS[String(ext ?? '').toLowerCase()] || '';
}

function mimeOfExt(ext) {
  return MIME_BY_EXT[String(ext ?? '').toLowerCase()] || '';
}

function mediaTypeOf(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'audio') return 'music';
  if (raw === 'image' || raw === 'video' || raw === 'music') return raw;
  return '';
}

/** P65-R11：音乐笔记里可选的音频路径（绝对路径原样，相对路径按第一个音乐根拼）。 */
function audioCandidateOf(note, roots) {
  const raw = String(note?.audio ?? note?.file ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return '';
  if (path.isAbsolute(raw)) return raw;
  const root = Array.isArray(roots) && roots.length ? roots[0] : '';
  return root ? path.join(root, raw) : '';
}

function hashId(prefix, realPath) {
  const digest = crypto.createHash('sha1').update(String(realPath).replace(/\\/g, '/').toLowerCase()).digest('hex');
  return `${prefix}_${digest.slice(0, 20)}`;
}

function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  const rel = path.relative(base, full);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function realRoot(value) {
  const abs = path.resolve(String(value ?? ''));
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function normalizeRoots(list) {
  const roots = [];
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item ?? '').trim();
    if (!value) continue;
    const real = realRoot(value);
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

function readJson(file, maxBytes) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return null; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 校验一个候选媒体文件，返回不含路径的 opaque 记录（file 只给服务端内部用）。
 * @returns {{ok:true, file:string, mime:string, type:string, size:number, id:string}|null}
 */
function inspectFile(file, { roots, prefix, maxBytes }) {
  const raw = String(file ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) return null;
  let stat;
  try { stat = fs.lstatSync(raw); } catch { return null; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
  if (Number(maxBytes) > 0 && stat.size > Number(maxBytes)) return null;
  let real;
  try { real = fs.realpathSync(raw); } catch { return null; }
  if (!roots.some((root) => isInside(root, real))) return null;
  const ext = extOf(real);
  const type = typeOfExt(ext);
  const mime = mimeOfExt(ext);
  if (!type || !mime) return null;
  return { ok: true, file: real, mime, type, size: Number(stat.size) || 0, id: hashId(prefix, real) };
}

function sortedByAt(items) {
  return items.sort((a, b) => {
    const left = Date.parse(a?.at) || 0;
    const right = Date.parse(b?.at) || 0;
    if (right !== left) return right - left;
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });
}

/**
 * @param {{dataRoot?:string, paintLibrary?:string, paintRoots?:string[]|Function, videoRoot?:string,
 *   musicNotes?:string, musicRoots?:string[], maxItems?:number, maxMediaBytes?:number, now?:Function}} options
 *   `paintRoots` 可以是数组或返回数组的函数（每次 list/resolve 重新取，配置改了不用重建）。
 *   `musicRoots`（P65-R11）只用来解析音乐笔记里**可选**的 `audio` 字段；不给就用数据根的
 *   `music/` 与 `video/music/`。没有这个文件时行为与 R11 之前逐字一致（mediaId=null）。
 */
export function createWorksReader(options = {}) {
  const dataRoot = String(options.dataRoot ?? '').trim();
  const paintLibrary = String(options.paintLibrary || (dataRoot ? path.join(dataRoot, 'paint', 'library.json') : ''));
  const videoRoot = String(options.videoRoot || (dataRoot ? path.join(dataRoot, 'video', 'clips') : ''));
  const musicNotes = String(options.musicNotes || (dataRoot ? path.join(dataRoot, 'music', 'notes.jsonl') : ''));
  // P65-R11：音乐笔记可选 `audio`（mp3/wav/m4a）——只读；根守门与画/视频同一口径。
  const musicRoots = normalizeRoots(Array.isArray(options.musicRoots) && options.musicRoots.length
    ? options.musicRoots
    : (dataRoot ? [path.join(dataRoot, 'music'), path.join(dataRoot, 'video', 'music')] : []));
  const maxItems = Math.max(1, Math.min(500, Number(options.maxItems) || 120));
  const maxMediaBytes = Math.max(0, Number(options.maxMediaBytes) || WORKS_MAX_BYTES);
  const paintRootsOf = typeof options.paintRoots === 'function'
    ? options.paintRoots
    : () => (Array.isArray(options.paintRoots) ? options.paintRoots : []);
  const now = typeof options.now === 'function' ? options.now : Date.now;

  function build() {
    const items = [];
    const files = new Map();
    const counts = { image: 0, video: 0, music: 0, total: 0 };

    // ── 画：data/paint/library.json 的条目，只认允许根内的真实文件 ─────────
    const paintRoots = normalizeRoots(paintRootsOf());
    const library = paintLibrary ? readJson(paintLibrary, MAX_LIBRARY_BYTES) : null;
    for (const entry of Array.isArray(library?.items) ? library.items.slice(0, MAX_PAINT_ITEMS) : []) {
      const rec = inspectFile(entry?.path, { roots: paintRoots, prefix: 'p', maxBytes: maxMediaBytes });
      if (!rec) continue;
      const type = mediaTypeOf(entry?.mediaType) || rec.type;
      const base = path.basename(rec.file, path.extname(rec.file));
      const title = text(base, 80) || 'ta 的画';
      const durationSec = Number(entry?.durationSec);
      const item = {
        id: rec.id,
        type,
        title,
        // P59-R5：画画库目前只有 `character`（角色名字串），没有 characterId。
        // 手机资料页按名字唯一匹配「最近 3 件作品」；R14 补 characterId 后改成按 id 匹配。
        character: text(entry?.character, 80),
        at: text(entry?.at || new Date(Number(entry?.mtimeMs) || now()).toISOString(), 40),
        thumbId: type === 'image' ? rec.id : null,
        mediaId: rec.id,
        mediaUrl: null,
        thumbUrl: null,
        ...(Number.isFinite(durationSec) && durationSec > 0 ? { durationMs: Math.round(durationSec * 1000) } : {}),
      };
      items.push(item);
      files.set(rec.id, rec);
    }

    // ── 视频：data/video/clips/<clip-id>/{clip.mp4,cover.jpg,meta.json} ───
    if (videoRoot) {
      const clipRoots = normalizeRoots([videoRoot]);
      let entries = [];
      try { entries = fs.readdirSync(videoRoot, { withFileTypes: true }); } catch { entries = []; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.')) continue;
        const folder = path.join(videoRoot, entry.name);
        const meta = readJson(path.join(folder, 'meta.json'), MAX_CLIP_META_BYTES);
        if (!meta || String(meta.id ?? '') !== entry.name) continue;
        const clip = inspectFile(meta.clip || path.join(folder, 'clip.mp4'), {
          roots: clipRoots, prefix: 'v', maxBytes: maxMediaBytes,
        });
        const cover = inspectFile(meta.cover || path.join(folder, 'cover.jpg'), {
          roots: clipRoots, prefix: 'vc', maxBytes: maxMediaBytes,
        });
        if (!clip && !cover) continue;
        let statMs = 0;
        try { statMs = fs.statSync(folder).mtimeMs; } catch {}
        const createdAt = Number(meta.createdAt) || statMs || now();
        const title = text(meta?.source?.title || meta?.title || entry.name, 80) || 'ta 的视频';
        const durationSec = Number(meta.durationSec);
        const item = {
          id: (clip || cover).id,
          type: 'video',
          title,
          at: new Date(createdAt).toISOString(),
          thumbId: cover ? cover.id : null,
          mediaId: clip ? clip.id : null,
          mediaUrl: null,
          thumbUrl: null,
          ...(Number.isFinite(durationSec) && durationSec > 0 ? { durationMs: Math.round(durationSec * 1000) } : {}),
        };
        items.push(item);
        if (clip) files.set(clip.id, clip);
        if (cover) files.set(cover.id, cover);
      }
    }

    // ── 音乐：data/music/notes.jsonl；有可选 audio 文件才可播放（否则 mediaId=null）──
    if (musicNotes) {
      let raw = '';
      try {
        const stat = fs.lstatSync(musicNotes);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_LIBRARY_BYTES) {
          raw = fs.readFileSync(musicNotes, 'utf8');
        }
      } catch { raw = ''; }
      const seen = new Set();
      let count = 0;
      for (const line of raw.split('\n')) {
        if (count >= MAX_MUSIC_NOTES) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        let note = null;
        try { note = JSON.parse(trimmed); } catch { continue; }
        if (!note || typeof note !== 'object' || Array.isArray(note)) continue;
        const title = text(note.title || note.name || note.sourceId, 80);
        if (!title) continue;
        const at = text(note.at || '', 40);
        const key = `${text(note.sourceId, 80)}|${title}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const id = `mu_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}`;
        // P65-R11：可选音频（note.audio / note.file）。没有就保持 mediaId=null（只有文字）。
        const audioFile = inspectFile(audioCandidateOf(note, musicRoots), {
          roots: musicRoots, prefix: 'mu', maxBytes: maxMediaBytes,
        });
        const audio = audioFile && audioFile.type === 'music' ? audioFile : null;
        items.push({
          id, type: 'music', title, at,
          character: text(note.character, 80),
          thumbId: null,
          mediaId: audio ? audio.id : null,
          mediaUrl: null,
          thumbUrl: null,
        });
        if (audio) files.set(audio.id, audio);
        count += 1;
      }
    }

    for (const item of items) {
      const type = ['image', 'video', 'music'].includes(item.type) ? item.type : 'image';
      counts[type] += 1;
      counts.total += 1;
    }
    sortedByAt(items);
    return { items: items.slice(0, maxItems), counts, files };
  }

  /** 列表：永远 ok，源不存在就是空列表。 */
  function list() {
    try {
      const built = build();
      return { ok: true, items: built.items, counts: built.counts, at: new Date(Number(now()) || Date.now()).toISOString() };
    } catch {
      return { ok: true, items: [], counts: { image: 0, video: 0, music: 0, total: 0 }, at: new Date().toISOString() };
    }
  }

  /** 按 opaque id 找真实文件；调用方只能给 id，不能给路径。 */
  function resolve(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted || wanted.length > 80 || !ID_RE.test(wanted)) {
      return { ok: false, code: 'MOBILE_WORKS_NOT_FOUND', status: 404, error: '这件作品不在了', hint: '' };
    }
    try {
      const built = build();
      const found = built.files.get(wanted);
      if (!found) {
        return { ok: false, code: 'MOBILE_WORKS_NOT_FOUND', status: 404, error: '这件作品不在了', hint: '' };
      }
      return { ok: true, ...found };
    } catch {
      return { ok: false, code: 'MOBILE_WORKS_NOT_FOUND', status: 404, error: '这件作品不在了', hint: '' };
    }
  }

  return { list, resolve };
}
