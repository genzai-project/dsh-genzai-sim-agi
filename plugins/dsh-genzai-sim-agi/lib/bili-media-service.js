/**
 * @file lib/bili-media-service.js
 * @role P49-R6：B站 页媒体/本地视频的**纯逻辑**：根守门、扩展名/大小白名单、上传落盘、
 *       回收站移动与撤回、缓存统计。HTTP 封装在 `lib/routes/bili-media.js`，这里不碰 req/res。
 * @exports MEDIA_EXTENSIONS, UPLOAD_EXTENSIONS, MEDIA_MAX_BYTES, UPLOAD_MAX_BYTES,
 *          mediaRoots, resolveMediaPath, listVideos, videosTrashStats,
 *          parseUploadName, uniqueName, receiveUpload, moveToTrash, restoreFromTrash,
 *          scanCacheStats, clearScanCache
 * @note 安全边界（P49-PLAN §3.9）：
 *       - 只服务 `<数据根>/shots` 与 `<数据根>/videos`；`path.resolve` 后与 `realpath` 双重比对；
 *       - 拒绝 `..`、绝对盘符（除非本身就是白名单根内的绝对路径）、符号链接出根；
 *       - 只读 `jpg/png/txt/json`，≤8MB；上传另有一套扩展白名单，≤500MB；
 *       - 删除=移动到 `data/videos/.trash/<日期>/`，不硬删；撤回=移回 videos 根。
 *       - 不读 `data/` 下其他目录（角色卡/记忆/配置/凭据一律不经过这里）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { VIDEO_EXTENSIONS, findSidecar } from '../tools/lib/local-video.mjs';

/** 媒体路由只读这几种（严格按 P49-PLAN §3.9，不收 .jpeg/.svg）。 */
export const MEDIA_EXTENSIONS = Object.freeze(['.jpg', '.png', '.txt', '.json']);
/** 上传白名单（比本地视频解析多认 .avi；都只认容器，不执行）。 */
export const UPLOAD_EXTENSIONS = Object.freeze(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv']);
export const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
export const UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
export const MAX_NAME_CHARS = 180;

const MEDIA_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
});
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function norm(value) {
  const resolved = path.resolve(String(value ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** target 是否在 root 内（带分隔符比较，防 `/shotsx` 前缀绕过）。 */
export function isInside(target, root) {
  if (!target || !root) return false;
  const base = norm(root);
  const t = norm(target);
  if (t === base) return true;
  return t.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error, ...(hint ? { hint } : {}), ...extra };
}

/** 两个白名单根（P53-R4：新根优先，旧根保留兼容；`GENZAI_VIDEO_LEGACY=1` 全走旧根）。 */
export function mediaRoots(dataRoot) {
  const base = String(dataRoot ?? '').trim();
  if (!base) return { ok: false, error: '没有解析到数据根' };
  const root = path.resolve(base);
  const video = path.join(root, 'video');
  const shotsOld = path.join(root, 'shots');
  const videosOld = path.join(root, 'videos');
  const shotsNew = path.join(video, 'shots');
  const videosNew = path.join(video, 'videos');
  const legacy = legacyMode();
  const shots = legacy ? shotsOld : (existsDir(shotsNew) ? shotsNew : shotsOld);
  const videos = legacy ? videosOld : (existsDir(videosNew) ? videosNew : videosOld);
  // 上传/回收站写新根（legacy 模式才写旧根）。
  const videosWrite = legacy ? videosOld : videosNew;
  return {
    ok: true,
    dataRoot: root,
    shots,
    videos,
    shotsOld,
    shotsNew,
    videosOld,
    videosNew,
    videosWrite,
    roots: legacy
      ? [...new Set([shotsOld, videosOld])]
      : [...new Set([shots, shotsOld, shotsNew, videos, videosOld, videosNew])],
  };
}

function existsDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function legacyMode() {
  return String(process.env.GENZAI_VIDEO_LEGACY ?? '').trim() === '1';
}

function realRoot(dir) {
  try { return fs.realpathSync(dir); } catch { return ''; }
}

/**
 * 解析 `?path=`：相对路径按数据根解析；绝对路径必须落在两个白名单根里。
 * @returns {{ok:true, file:string, root:string, size:number, mime:string}
 *          |{ok:false, code:string, error:string, hint?:string, status?:number}}
 */
export function resolveMediaPath(dataRoot, rawPath) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return fail('BILI_MEDIA_ROOT', roots.error);
  const raw = String(rawPath ?? '');
  if (!raw.trim()) return fail('BILI_MEDIA_PATH', '缺少 path 参数', '只在观看历史里点图片/清单，不要手拼地址');
  if (raw.length > 4096) return fail('BILI_MEDIA_PATH', 'path 太长');
  if (CONTROL_RE.test(raw)) return fail('BILI_MEDIA_PATH', 'path 里有控制字符');
  const text = raw.trim();
  // `file://`、UNC、盘符以外的冒号一律拒绝（不给「路径解析成相对名字」的机会）。
  if (/^[a-z]+:\/\//i.test(text)) return fail('BILI_MEDIA_PATH', '不接受 URL，只接受文件路径');
  const isAbsolute = path.isAbsolute(text);
  if (!isAbsolute && /^[A-Za-z]:/.test(text)) return fail('BILI_MEDIA_PATH', '不接受盘符开头但非绝对的路径');
  if (path.sep === '\\' && !isAbsolute && /^[\\/]{2}/.test(text)) return fail('BILI_MEDIA_PATH', '不接受 UNC 路径');
  // 穿越：任何一段是 `..` 都直接拒，不做「解析后还在根里就放行」的宽容。
  const segments = text.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) return fail('BILI_MEDIA_TRAVERSAL', 'path 里不能带 ..', '媒体只能从 data/shots、data/videos 里读');
  const target = isAbsolute ? path.resolve(text) : path.resolve(roots.dataRoot, ...segments);
  const rootsList = roots.roots;
  if (!rootsList.some((root) => isInside(target, root))) {
    return fail('BILI_MEDIA_OUTSIDE', '只允许读 data/shots、data/videos 与 data/video/{shots,videos}', '角色卡/记忆/配置不经过媒体接口', { status: 403 });
  }
  const ext = path.extname(target).toLowerCase();
  if (!MEDIA_EXTENSIONS.includes(ext)) {
    return fail('BILI_MEDIA_EXT', `只允许 ${MEDIA_EXTENSIONS.join(' / ')}（收到 ${ext || '无扩展名'}）`, '分镜图/字幕条/清单才走这个接口', { status: 403 });
  }
  let lstat;
  try { lstat = fs.lstatSync(target); } catch { return fail('BILI_MEDIA_NOT_FOUND', '文件已经不在了', '缓存 7 天后会自动清；重新看一次视频会生成新图', { status: 404 }); }
  if (lstat.isSymbolicLink()) {
    // 链接本身不服务；解析后的真实路径必须仍能通过下面的根检查。
    let real = '';
    try { real = fs.realpathSync(target); } catch { return fail('BILI_MEDIA_NOT_FOUND', '链接目标不存在', '', { status: 404 }); }
    if (!rootsList.some((root) => {
      const rr = realRoot(root);
      return rr && isInside(real, rr);
    })) return fail('BILI_MEDIA_LINK_OUTSIDE', '符号链接指向白名单根之外', '把图放回 data/shots 再试', { status: 403 });
    return finishResolve(real, rootsList);
  }
  if (!lstat.isFile()) return fail('BILI_MEDIA_NOT_FILE', '目标不是普通文件', '', { status: 404 });
  return finishResolve(target, rootsList);
}

function finishResolve(target, rootsList) {
  // realpath 比对：防「白名单根里的 junction/软链把真实文件指到根外」。
  let realFile = '';
  try { realFile = fs.realpathSync(target); } catch { return fail('BILI_MEDIA_NOT_FOUND', '文件已经不在了', '', { status: 404 }); }
  const matched = rootsList.find((root) => {
    const rr = realRoot(root);
    return rr && isInside(realFile, rr);
  });
  if (!matched) return fail('BILI_MEDIA_OUTSIDE', '真实路径落在白名单根之外', '把文件放回 data/shots / data/videos', { status: 403 });
  let stat;
  try { stat = fs.statSync(realFile); } catch { return fail('BILI_MEDIA_NOT_FOUND', '文件已经不在了', '', { status: 404 }); }
  if (!stat.isFile()) return fail('BILI_MEDIA_NOT_FILE', '目标不是普通文件', '', { status: 404 });
  if (stat.size > MEDIA_MAX_BYTES) {
    return fail('BILI_MEDIA_TOO_LARGE', `文件 ${(stat.size / 1024 / 1024).toFixed(1)}MB 超过 8MB`, '先缩小/压缩，或只用分镜图', { status: 413 });
  }
  const ext = path.extname(realFile).toLowerCase();
  return {
    ok: true,
    file: realFile,
    root: matched,
    size: stat.size,
    mime: MEDIA_MIME[ext] ?? 'application/octet-stream',
    ext,
  };
}

/**
 * 校验上传文件名：只接受单段文件名，扩展名白名单，无控制字符/Windows 非法字符。
 * @returns {{ok:true,name:string,ext:string}|{ok:false,code:string,error:string,hint?:string}}
 */
export function parseUploadName(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return fail('BILI_UPLOAD_NAME', '缺少 x-filename（上传必须带文件名）', '刷新页面重试');
  if (text.length > MAX_NAME_CHARS) return fail('BILI_UPLOAD_NAME', `文件名超过 ${MAX_NAME_CHARS} 字`, '改短一点再传');
  if (CONTROL_RE.test(text)) return fail('BILI_UPLOAD_NAME', '文件名里有控制字符', '重命名后再传');
  if (/[\\/]/.test(text) || path.isAbsolute(text) || /^[A-Za-z]:/.test(text)) {
    return fail('BILI_UPLOAD_NAME', '只接受文件名，不接受路径', '把文件拖进上传框即可，不用填目录');
  }
  if (text === '.' || text === '..' || /^\.+$/.test(text)) return fail('BILI_UPLOAD_NAME', '文件名不合法', '重命名后再传');
  if (/[<>:"|?*]/.test(text)) return fail('BILI_UPLOAD_NAME', '文件名里有 Windows 不允许的字符（< > : " | ? *）', '重命名后再传');
  if (text.startsWith('.') || text.startsWith(' ')) return fail('BILI_UPLOAD_NAME', '文件名不能以点或空格开头', '重命名后再传');
  const ext = path.extname(text).toLowerCase();
  if (!UPLOAD_EXTENSIONS.includes(ext)) {
    return fail('BILI_UPLOAD_EXT', `只支持 ${UPLOAD_EXTENSIONS.join(' / ')}（收到 ${ext || '无扩展名'}）`, '视频转成 mp4 再传');
  }
  return { ok: true, name: text, ext };
}

/** 重名自动加 `-2`、`-3`……（不覆盖原文件）。 */
export function uniqueName(dir, name) {
  const base = String(name ?? '');
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let candidate = base;
  for (let n = 2; n < 10000; n += 1) {
    let exists = false;
    try { exists = fs.existsSync(path.join(dir, candidate)); } catch { exists = false; }
    if (!exists) return candidate;
    candidate = `${stem}-${n}${ext}`;
  }
  return `${stem}-${randomUUID().slice(0, 8)}${ext}`;
}

/**
 * 把请求体流式写入 `<videos>/.upload-<uuid>.part`；超限/中断会清掉临时文件。
 * @returns {Promise<{ok:true,temp:string,bytes:number}|{ok:false,status:number,code:string,error:string,hint?:string}>}
 */
export function receiveUpload(req, { dir, limit = UPLOAD_MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    let size = 0;
    let settled = false;
    let temp = '';
    let stream = null;
    const cleanup = () => {
      try { stream?.destroy(); } catch {}
      if (temp) { try { fs.unlinkSync(temp); } catch {} }
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (!value.ok) cleanup();
      resolve(value);
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      temp = path.join(dir, `.upload-${Date.now()}-${randomUUID().replace(/-/g, '')}.part`);
      stream = fs.createWriteStream(temp, { flags: 'wx' });
    } catch (error) {
      settle({ ok: false, status: 500, code: 'BILI_UPLOAD_DIR', error: `建不了上传临时文件：${error?.code ?? error}`, hint: '检查 data/videos 目录权限' });
      return;
    }
    stream.on('error', (error) => {
      settle({ ok: false, status: 500, code: 'BILI_UPLOAD_WRITE', error: `写上传临时文件失败：${error?.code ?? error}`, hint: '磁盘满了或目录不可写' });
    });
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settle({ ok: false, status: 413, code: 'BILI_UPLOAD_TOO_LARGE', error: `文件超过 ${(limit / 1024 / 1024).toFixed(0)}MB 上限`, hint: '先压缩或切成小段再传' });
        try { req.destroy(); } catch {}
        return;
      }
      if (!stream.write(chunk)) {
        req.pause();
        stream.once('drain', () => { try { req.resume(); } catch {} });
      }
    });
    req.on('aborted', () => {
      settle({ ok: false, status: 400, code: 'BILI_UPLOAD_ABORTED', error: '上传被中断', hint: '重新选文件再传' });
    });
    req.on('error', (error) => {
      settle({ ok: false, status: 400, code: 'BILI_UPLOAD_ABORTED', error: `上传读取出错：${error?.code ?? error}`, hint: '重新选文件再传' });
    });
    req.on('end', () => {
      if (settled) return;
      stream.end(() => {
        if (settled) return;
        if (size === 0) {
          settle({ ok: false, status: 400, code: 'BILI_UPLOAD_EMPTY', error: '文件是空的', hint: '换一个视频再传' });
          return;
        }
        settled = true;
        resolve({ ok: true, temp, bytes: size });
      });
    });
  });
}

/**
 * 把临时文件 rename 到最终名字（先算唯一名，不覆盖）。
 * @returns {{ok:true,name:string,file:string,bytes:number}|{ok:false,code:string,error:string,hint?:string,status?:number}}
 */
export function commitUpload(temp, { dir, name }) {
  let file = '';
  try {
    const finalName = uniqueName(dir, name);
    file = path.join(dir, finalName);
    fs.renameSync(temp, file);
    const stat = fs.statSync(file);
    return { ok: true, name: finalName, file, bytes: stat.size };
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    try { if (file) fs.unlinkSync(file); } catch {}
    return fail('BILI_UPLOAD_COMMIT', `保存上传视频失败：${error?.code ?? error}`, '检查 data/videos 是否可写', { status: 500 });
  }
}

/**
 * 列 `<videos>`（不递归、不跟链接）；有 probe 才读时长，避免每次刷新都跑 ffmpeg。
 * @returns {{ok:true, root:string, items:Array, trash:{files:number,bytes:number}, truncated:boolean}
 *          |{ok:false, code:string, error:string, root:string, items:[]}}
 */
export function listVideos({ dataRoot, probe = null, limit = 200 } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return { ok: false, code: 'BILI_VIDEOS_ROOT', error: roots.error, root: '', items: [] };
  const bases = legacyMode()
    ? [roots.videosOld]
    : [...new Set([roots.videos, roots.videosNew, roots.videosOld])];
  const merged = [];
  const seen = new Set();
  let anyMissing = true;
  let truncated = false;
  const exts = [...new Set([...VIDEO_EXTENSIONS, ...UPLOAD_EXTENSIONS])];
  for (const base of bases) {
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, code: 'BILI_VIDEOS_LIST', error: `列不了 ${base}：${error?.code ?? error}`, root: base, items: [] };
    }
    anyMissing = false;
    const items = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (entry.name.startsWith('.')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!exts.includes(ext)) continue;
      const file = path.join(base, entry.name);
      let stat;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const sidecar = findSidecar(file);
      items.push({
        name: entry.name,
        size: stat.size,
        ext,
        duration: 0,
        hasSubtitle: sidecar.ok === true,
        subtitleExt: sidecar.ok ? sidecar.ext : '',
        mtime: stat.mtimeMs,
      });
      if (items.length >= Math.max(1, Number(limit) || 200)) { truncated = true; break; }
    }
    items.sort((a, b) => b.mtime - a.mtime);
    for (const item of items) {
      if (seen.has(item.name)) continue; // 新根优先，旧根只补新根没有的
      seen.add(item.name);
      merged.push(item);
      if (merged.length >= Math.max(1, Number(limit) || 200)) { truncated = true; break; }
    }
    if (merged.length >= Math.max(1, Number(limit) || 200)) break;
  }
  if (typeof probe === 'function') {
    for (const item of merged.slice(0, 24)) {
      const file = bases.map((base) => path.join(base, item.name)).find((candidate) => fs.existsSync(candidate));
      if (!file) continue;
      const probed = probe(file);
      if (probed?.ok) {
        item.duration = Number(probed.duration) || 0;
        item.width = Number(probed.width) || 0;
        item.height = Number(probed.height) || 0;
      } else {
        item.probeError = probed?.error ?? '读不出时长';
      }
    }
  }
  merged.sort((a, b) => b.mtime - a.mtime);
  return {
    ok: true,
    root: roots.videos,
    roots: bases,
    items: merged,
    trash: videosTrashStats({ dataRoot, legacy: true }),
    truncated,
    missing: anyMissing,
  };
}

function walkFiles(dir, out = [], depth = 0) {
  if (depth > 4) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkFiles(full, out, depth + 1); continue; }
    if (!entry.isFile()) continue;
    try {
      const stat = fs.lstatSync(full);
      if (stat.isFile()) out.push({ file: full, size: stat.size, mtime: stat.mtimeMs });
    } catch {}
  }
  return out;
}

export function videosTrashStats({ dataRoot, legacy = true } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return { files: 0, bytes: 0, roots: [] };
  const bases = legacyMode()
    ? [roots.videosOld]
    : (legacy ? [...new Set([roots.videosNew, roots.videosOld])] : [roots.videos]);
  const all = [];
  for (const base of bases) all.push(...walkFiles(path.join(base, '.trash')));
  return {
    files: all.length,
    bytes: all.reduce((sum, item) => sum + item.size, 0),
    roots: bases,
  };
}

/**
 * 删除（移动到回收站）：只接受 `<videos>` 顶层的白名单视频。
 * @returns {{ok:true,name:string,trashPath:string,trashRel:string,bytes:number}
 *          |{ok:false,code:string,error:string,hint?:string,status?:number}}
 */
export function moveToTrash({ dataRoot, name, now = new Date() } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return fail('BILI_VIDEOS_ROOT', roots.error);
  // 删除也要认本地视频里已有的 .ts/.m4v：不做上传白名单限制。
  const fileName = String(name ?? '').trim();
  if (!fileName || /[\\/]/.test(fileName) || path.isAbsolute(fileName) || /^[A-Za-z]:/.test(fileName) || fileName === '..' || CONTROL_RE.test(fileName)) {
    return fail('BILI_VIDEOS_NAME', '只接受 data/videos 顶层的一个视频文件名', '刷新列表再点删除');
  }
  const ext = path.extname(fileName).toLowerCase();
  const exts = [...new Set([...VIDEO_EXTENSIONS, ...UPLOAD_EXTENSIONS])];
  if (!exts.includes(ext)) return fail('BILI_VIDEOS_EXT', `不是视频文件：${fileName}`, '只删除 data/videos 或 data/video/videos 里的视频');
  const candidateRoots = legacyMode()
    ? [roots.videosOld]
    : [...new Set([roots.videos, roots.videosNew, roots.videosOld])];
  let source = '';
  let sourceRoot = '';
  for (const base of candidateRoots) {
    const candidate = path.resolve(base, fileName);
    if (!isInside(candidate, base)) continue;
    if (!fs.existsSync(candidate)) continue;
    source = candidate;
    sourceRoot = base;
    break;
  }
  if (!source) return fail('BILI_VIDEOS_NOT_FOUND', '文件已经不在了', '刷新列表', { status: 404 });
  let realSource = '';
  try { realSource = fs.realpathSync(source); } catch { return fail('BILI_VIDEOS_NOT_FOUND', '文件已经不在了', '刷新列表', { status: 404 }); }
  const realVideos = realRoot(sourceRoot);
  if (!realVideos || !isInside(realSource, realVideos)) return fail('BILI_VIDEOS_OUTSIDE', '文件真实路径不在视频根内', '', { status: 403 });
  let stat;
  try { stat = fs.lstatSync(source); } catch { return fail('BILI_VIDEOS_NOT_FOUND', '文件已经不在了', '刷新列表', { status: 404 }); }
  if (stat.isSymbolicLink() || !stat.isFile()) return fail('BILI_VIDEOS_NOT_FILE', '只删除普通视频文件', '', { status: 400 });
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const trashDir = path.join(roots.videosWrite, '.trash', day);
  try { fs.mkdirSync(trashDir, { recursive: true }); } catch (error) {
    return fail('BILI_VIDEOS_TRASH', `建不了回收站：${error?.code ?? error}`, '检查 data/video/videos 可写', { status: 500 });
  }
  const trashName = uniqueName(trashDir, fileName);
  const trashPath = path.join(trashDir, trashName);
  try {
    fs.renameSync(source, trashPath);
  } catch (error) {
    return fail('BILI_VIDEOS_TRASH', `移到回收站失败：${error?.code ?? error}`, '文件可能正在被占用；关掉播放器再试', { status: 500 });
  }
  return {
    ok: true,
    name: fileName,
    trashPath,
    trashRel: path.relative(roots.dataRoot, trashPath).split(path.sep).join('/'),
    bytes: stat.size,
  };
}

/**
 * 撤回：把 `.trash` 里的文件移回 `<videos>`（重名自动加序号）。
 * @returns {{ok:true,name:string,file:string}|{ok:false,code:string,error:string,hint?:string,status?:number}}
 */
export function restoreFromTrash({ dataRoot, trashPath } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return fail('BILI_VIDEOS_ROOT', roots.error);
  const text = String(trashPath ?? '').trim();
  if (!text || CONTROL_RE.test(text)) return fail('BILI_VIDEOS_RESTORE', '缺少要撤回的回收站路径', '重新删除一次再点撤回');
  const segments = text.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) return fail('BILI_VIDEOS_RESTORE', '路径里不能带 ..', '', { status: 403 });
  const absolute = path.isAbsolute(text) ? path.resolve(text) : path.resolve(roots.dataRoot, ...segments);
  const trashDirs = [...new Set((legacyMode()
    ? [roots.videosOld]
    : [roots.videosWrite, roots.videosNew, roots.videosOld]).map((base) => path.resolve(base, '.trash')))];
  const trashRoot = trashDirs.find((dir) => isInside(absolute, dir));
  if (!trashRoot) return fail('BILI_VIDEOS_RESTORE', '只能撤回视频根 .trash 里的文件', '', { status: 403 });
  const realTrash = realRoot(trashRoot);
  let realFile = '';
  try { realFile = fs.realpathSync(absolute); } catch { return fail('BILI_VIDEOS_NOT_FOUND', '回收站里没有这个文件', '可能已经被 cache 清掉了', { status: 404 }); }
  if (!realTrash || !isInside(realFile, realTrash)) return fail('BILI_VIDEOS_RESTORE', '回收站路径越界', '', { status: 403 });
  let stat;
  try { stat = fs.lstatSync(absolute); } catch { return fail('BILI_VIDEOS_NOT_FOUND', '回收站里没有这个文件', '', { status: 404 }); }
  if (stat.isSymbolicLink() || !stat.isFile()) return fail('BILI_VIDEOS_RESTORE', '只能撤回普通文件', '', { status: 400 });
  const ext = path.extname(absolute).toLowerCase();
  const exts = [...new Set([...VIDEO_EXTENSIONS, ...UPLOAD_EXTENSIONS])];
  if (!exts.includes(ext)) return fail('BILI_VIDEOS_RESTORE', '不是视频文件', '', { status: 400 });
  const finalName = uniqueName(roots.videosWrite, path.basename(absolute));
  const dest = path.join(roots.videosWrite, finalName);
  try {
    fs.renameSync(absolute, dest);
  } catch (error) {
    return fail('BILI_VIDEOS_RESTORE', `撤回失败：${error?.code ?? error}`, '检查 data/videos 是否可写', { status: 500 });
  }
  // 清掉回收站里的空日期目录（不动其他日期/文件）。
  try {
    const parent = path.dirname(absolute);
    if (parent !== trashRoot && !fs.readdirSync(parent).length) fs.rmdirSync(parent);
  } catch {}
  return { ok: true, name: finalName, file: dest };
}

/** 分镜/字幕缓存占用（新根 + 旧根；统计用，不代表都会被清理）。 */
export function shotsCacheStats({ dataRoot } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return { files: 0, bytes: 0, roots: [] };
  const bases = legacyMode()
    ? [roots.shotsOld]
    : [...new Set([roots.shotsNew, roots.shotsOld])];
  const all = [];
  for (const base of bases) all.push(...walkFiles(base));
  return {
    files: all.length,
    bytes: all.reduce((sum, item) => sum + item.size, 0),
    roots: bases,
  };
}

/** scan-cache 占用（新根 + 旧根；R5 的 cache 命令同一目录）。只统计直接存放的 .json。 */
export function scanCacheStats({ dataRoot } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return { dir: '', dirs: [], files: 0, bytes: 0, oldest: 0 };
  const dirs = legacyMode()
    ? [path.join(roots.shotsOld, 'scan-cache')]
    : [...new Set([path.join(roots.shotsNew, 'scan-cache'), path.join(roots.shotsOld, 'scan-cache')])];
  const files = dirs.flatMap((dir) => walkFiles(dir).filter((item) => item.file.toLowerCase().endsWith('.json')));
  return {
    dir: dirs[0],
    dirs,
    files: files.length,
    bytes: files.reduce((sum, item) => sum + item.size, 0),
    oldest: files.length ? Math.min(...files.map((item) => item.mtime)) : 0,
  };
}

/** 清理 scan-cache：默认只清当前根；`legacy` 时新旧一起清（cache --legacy）。 */
export function clearScanCache({ dataRoot, legacy = false } = {}) {
  const roots = mediaRoots(dataRoot);
  if (!roots.ok) return fail('BILI_CACHE_ROOT', '没有解析到数据根');
  const dirs = legacyMode()
    ? [path.join(roots.shotsOld, 'scan-cache')]
    : (legacy
      ? [...new Set([path.join(roots.shotsNew, 'scan-cache'), path.join(roots.shotsOld, 'scan-cache')])]
      : [path.join(roots.shots, 'scan-cache')]);
  let removed = 0;
  let bytes = 0;
  for (const dir of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return fail('BILI_CACHE_CLEAR', `读不了扫描缓存：${error?.code ?? error}`, '检查 data/video/shots/scan-cache 权限', { status: 500 });
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!entry.name.toLowerCase().endsWith('.json')) continue;
      const file = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) continue;
        fs.unlinkSync(file);
        removed += 1;
        bytes += stat.size;
      } catch {}
    }
  }
  return { ok: true, removed, bytes, dir: dirs[0], dirs };
}
