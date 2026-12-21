/**
 * @file local-video.mjs
 * @role 本地视频（`<数据根>/videos/`）的解析、列表与探针；B站 面只能经 `watch-video --local` 读。
 * @exports VIDEO_EXTENSIONS, MAX_VIDEO_BYTES, MAX_VIDEO_DURATION, videosRoot,
 *          isInsideVideosRoot, resolveLocalVideo, listLocalVideos, findSidecar, localInfo,
 *          videosTrashRoot, videosTrashStats, pruneVideosTrash
 * @note 安全边界（P47-PLAN §3.6）：
 *       - 只认固定目录 `<数据根>/videos/`（路径只从 `src/data-home.js` 的 `dataPaths()` 来）；
 *       - 拒绝绝对路径、`..`、控制字符、目录外路径；
 *       - 只认白名单扩展名、普通文件（lstat，不跟符号链接/junction）、≤2GB、时长 ≤2 小时；
 *       - 列表不递归、不跟链接；sidecar 只读同目录同名 `.srt → .ass → .vtt`；
 *       - 不删除、不移动、不改写 `data/videos` 里的文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataPaths, resolveDataHome } from '../../../../src/data-home.js'
import { probeVideo } from './video-scan.mjs'

/** 只认这些容器（大小写不敏感）。 */
export const VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.mkv', '.webm', '.mov', '.flv', '.ts', '.m4v'])
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_VIDEO_DURATION = 2 * 3600
export const MAX_LIST_ITEMS = 200

const CONTROL_RE = /[\u0000-\u001f\u007f]/
const SEP_RE = /[\\/]+/

/** `<数据根>/videos`（迁移前根；每次调用重算）。 */
export function previousVideosRoot() {
  try {
    return dataPaths(resolveDataHome()).videos
  } catch {
    return ''
  }
}

/** `<数据根>/video/videos`（P53-R4 新根）。 */
export function newVideosRoot() {
  try {
    return dataPaths(resolveDataHome()).videoVideos
  } catch {
    return ''
  }
}

function existsDir(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function legacyMode() {
  return String(process.env.GENZAI_VIDEO_LEGACY ?? '').trim() === '1'
}

/** 当前本地视频根：`GENZAI_VIDEO_LEGACY=1` → 旧根；新根存在 → 新根；否则旧根。 */
export function videosRoot() {
  try {
    const paths = dataPaths(resolveDataHome())
    if (legacyMode()) return paths.videos
    return existsDir(paths.videoVideos) ? paths.videoVideos : paths.videos
  } catch {
    return ''
  }
}

/** 新旧两棵本地视频树（新根优先）；`GENZAI_VIDEO_LEGACY=1` 时只认旧根。 */
export function videosRoots() {
  if (legacyMode()) return [...new Set([previousVideosRoot()].filter(Boolean))]
  const next = newVideosRoot()
  const previous = previousVideosRoot()
  return [...new Set([next, previous].filter(Boolean))]
}

const DAY_MS = 24 * 60 * 60 * 1000

/** `<数据根>/videos/.trash`（P49-R6 删除进这里；cache 按保留期清）。 */
export function videosTrashRoot(root = videosRoot()) {
  return root ? path.join(String(root), '.trash') : ''
}

function walkTrashFiles(dir, out = [], depth = 0) {
  if (depth > 4) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) { walkTrashFiles(full, out, depth + 1); continue }
    if (!entry.isFile()) continue
    try {
      const st = fs.lstatSync(full)
      if (st.isFile()) out.push({ full, size: st.size, mtime: st.mtimeMs })
    } catch {}
  }
  return out
}

/** 回收站占用（给 `cache` 命令/设置卡看）。只统计 `<videos>/.trash`，不碰正式视频。 */
export function videosTrashStats({ root = videosRoot() } = {}) {
  const trash = videosTrashRoot(root)
  const files = trash ? walkTrashFiles(trash) : []
  return {
    root: trash,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
  }
}

function removeEmptyTrashDirs(dir, depth = 0) {
  if (depth > 4) return
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    removeEmptyTrashDirs(full, depth + 1)
    try {
      if (!fs.readdirSync(full).length) fs.rmdirSync(full)
    } catch {}
  }
}

/**
 * 按保留期清 `<videos>/.trash`（P49-R5）。只删 `.trash` 内的普通文件，不碰正式视频；
 * `retentionDays <= 0` 视为不清理。删除后顺手收掉空的日期目录。
 * @returns {{root:string, retentionDays:number, files:number, bytes:number, removed:number, freed:number, errors:Array}}
 */
export function pruneVideosTrash({ root = videosRoot(), now = Date.now(), retentionDays = 7 } = {}) {
  const trash = videosTrashRoot(root)
  const retention = Number(retentionDays)
  if (!trash || !(retention > 0)) {
    const stats = videosTrashStats({ root })
    return { ...stats, retentionDays: retention, removed: 0, freed: 0, errors: [] }
  }
  const cutoff = Number(now) - retention * DAY_MS
  const removed = []
  const errors = []
  for (const file of walkTrashFiles(trash)) {
    if (file.mtime >= cutoff) continue
    try {
      fs.rmSync(file.full, { force: true })
      removed.push(file)
    } catch (error) {
      errors.push({ file: file.full, error: String(error?.message ?? error) })
    }
  }
  try { removeEmptyTrashDirs(trash) } catch {}
  const left = walkTrashFiles(trash)
  return {
    root: trash,
    retentionDays: retention,
    files: left.length,
    bytes: left.reduce((sum, file) => sum + file.size, 0),
    removed: removed.length,
    freed: removed.reduce((sum, file) => sum + file.size, 0),
    errors,
  }
}

function norm(value) {
  const resolved = path.resolve(String(value ?? ''))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** target 是否在 root 内（带分隔符比较，防 `/videosx` 前缀绕过）。不传 root 时认新旧两棵树。 */
export function isInsideVideosRoot(target, root = '') {
  if (!target) return false
  const roots = String(root ?? '').trim() ? [String(root)] : videosRoots()
  return roots.some((candidate) => {
    if (!candidate) return false
    const base = norm(candidate)
    const t = norm(target)
    if (t === base) return true
    return t.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`)
  })
}

function fail(code, error) {
  return { ok: false, code, error }
}

function statFile(file) {
  try {
    const st = fs.lstatSync(file)
    return st
  } catch {
    return null
  }
}

/**
 * 解析一个 `<数据根>/videos/` 里的文件名。
 *
 * @param {string} name 用户给的文件名（可带子目录，但不允许绝对路径/穿越）
 * @param {{root?:string, ffmpeg?:string, probe?:Function, maxBytes?:number, maxDuration?:number,
 *          checkDuration?:boolean}} [opts] `probe` 可注入（测试不依赖 ffmpeg）
 * @returns {{ok:true, name:string, file:string, size:number, ext:string, duration:number,
 *            width:number, height:number, hasAudio:boolean, probed:boolean}
 *          |{ok:false, code:string, error:string}}
 */
export function resolveLocalVideo(name, opts = {}) {
  const explicit = String(opts?.root ?? '').trim()
  if (explicit) return resolveLocalVideoInRoot(name, { ...opts, root: explicit })
  const primary = videosRoot()
  const first = resolveLocalVideoInRoot(name, { ...opts, root: primary })
  if (first.ok || first.code !== 'LOCAL_VIDEO_NOT_FOUND') return first
  // 新根优先、旧根回退：只对“新根里找不到”回退，绝对路径/穿越/扩展名错误不回退。
  const previous = previousVideosRoot()
  if (previous && path.resolve(previous) !== path.resolve(primary) && existsDir(previous)) {
    const second = resolveLocalVideoInRoot(name, { ...opts, root: previous })
    if (second.ok) return { ...second, legacyRoot: true }
  }
  return first
}

function resolveLocalVideoInRoot(name, {
  root = '',
  ffmpeg = '',
  probe = null,
  maxBytes = MAX_VIDEO_BYTES,
  maxDuration = MAX_VIDEO_DURATION,
  checkDuration = true,
} = {}) {
  const raw = String(name ?? '')
  if (!raw.trim()) return fail('LOCAL_VIDEO_EMPTY', '--local 后面要跟文件名（例如 --local 录屏.mp4）')
  if (CONTROL_RE.test(raw)) return fail('LOCAL_VIDEO_NAME', '文件名里不能有控制字符')
  const text = raw.trim()
  // 绝对路径 / UNC / 盘符：直接拒（不允许读 videos 目录之外）。
  if (path.isAbsolute(text) || /^[A-Za-z]:/.test(text) || /^[\\/]{2}/.test(text)) {
    return fail('LOCAL_VIDEO_ABSOLUTE', '只接受 `<数据根>/videos/` 里的相对文件名，不接受绝对路径')
  }
  const parts = text.split(SEP_RE).filter((part) => part && part !== '.')
  if (!parts.length) return fail('LOCAL_VIDEO_EMPTY', '文件名是空的')
  if (parts.includes('..')) return fail('LOCAL_VIDEO_TRAVERSAL', '文件名里不能带 ..（不能读 videos 目录之外）')
  const base = String(root ?? '').trim()
  if (!base) return fail('LOCAL_VIDEO_NOT_CONFIGURED', '没有解析到数据根（dataPaths().videos 为空）')
  const ext = path.extname(parts[parts.length - 1]).toLowerCase()
  if (!VIDEO_EXTENSIONS.includes(ext)) {
    return fail('LOCAL_VIDEO_EXT', `只认本地视频扩展名：${VIDEO_EXTENSIONS.join(' ')}（收到 ${ext || '无扩展名'}）`)
  }
  const file = path.resolve(base, ...parts)
  if (!isInsideVideosRoot(file, base)) {
    return fail('LOCAL_VIDEO_OUTSIDE', '解析后的路径不在 `<数据根>/videos/` 内')
  }
  const st = statFile(file)
  if (!st) return fail('LOCAL_VIDEO_NOT_FOUND', `找不到文件：${file}`)
  // lstat + isFile：符号链接/junction 的 isFile() 是 false，天然不跟。
  if (st.isSymbolicLink()) return fail('LOCAL_VIDEO_LINK', '不读符号链接（把视频本体放进 videos 目录）')
  if (!st.isFile()) return fail('LOCAL_VIDEO_NOT_FILE', '不是普通文件（目录/设备/链接都不读）')
  if (st.size > maxBytes) {
    return fail('LOCAL_VIDEO_TOO_LARGE', `视频 ${(st.size / 1024 / 1024 / 1024).toFixed(2)}GB 超过 ${(maxBytes / 1024 / 1024 / 1024).toFixed(0)}GB 上限`)
  }
  const result = {
    ok: true,
    name: parts.join('/'),
    file,
    size: st.size,
    ext,
    duration: 0,
    width: 0,
    height: 0,
    hasAudio: false,
    probed: false,
  }
  if (!checkDuration) return result
  const canProbe = typeof probe === 'function' || Boolean(ffmpeg)
  if (!canProbe) return result
  const probed = typeof probe === 'function' ? probe(file) : probeVideo(ffmpeg, file)
  if (!probed || probed.ok !== true) {
    return fail('LOCAL_PROBE_FAILED', `读不出视频时长：${probed?.error ?? 'ffmpeg -i 失败'}`)
  }
  if (Number(probed.duration) > maxDuration) {
    return fail('LOCAL_VIDEO_TOO_LONG', `视频 ${Math.round(probed.duration / 60)} 分钟超过 ${Math.round(maxDuration / 60)} 分钟上限（用 --from/--to 看片段也不行）`)
  }
  return {
    ...result,
    duration: Number(probed.duration) || 0,
    width: Number(probed.width) || 0,
    height: Number(probed.height) || 0,
    hasAudio: probed.hasAudio === true,
    probed: true,
  }
}

/**
 * 列 `<数据根>/videos/`（不递归、不跟符号链接）；有 ffmpeg/注入 probe 时顺带读时长。
 * @returns {{ok:true, root:string, items:Array<{name:string,size:number,duration:number,ext:string,
 *           probeError?:string}>, truncated:boolean, error?:string}
 *          |{ok:false, code:string, error:string, root:string, items:[]}}
 */
export function listLocalVideos(opts = {}) {
  const explicit = String(opts?.root ?? '').trim()
  if (explicit) return listLocalVideosInRoot({ ...opts, root: explicit })
  const primary = videosRoot()
  const first = listLocalVideosInRoot({ ...opts, root: primary })
  const previous = previousVideosRoot()
  if (!first.ok || !previous || path.resolve(previous) === path.resolve(primary) || !existsDir(previous)) return first
  const second = listLocalVideosInRoot({ ...opts, root: previous })
  if (!second.ok) return first
  // 新根优先、旧根补充：迁移后两棵树里同名文件只显示新根那份。
  const seen = new Set(first.items.map((item) => item.name))
  const merged = [...first.items]
  for (const item of second.items) {
    if (seen.has(item.name)) continue
    seen.add(item.name)
    merged.push(item)
  }
  merged.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return {
    ok: true,
    root: first.root,
    legacyRoot: second.root,
    items: merged,
    truncated: first.truncated || second.truncated,
    missing: first.missing === true && second.missing === true,
  }
}

function listLocalVideosInRoot({ root = '', ffmpeg = '', probe = null, limit = MAX_LIST_ITEMS } = {}) {
  const base = String(root ?? '').trim()
  if (!base) return { ok: false, code: 'LOCAL_VIDEO_NOT_CONFIGURED', error: '没有解析到数据根', root: '', items: [] }
  let entries
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, root: base, items: [], truncated: false, missing: true }
    }
    return { ok: false, code: 'LOCAL_VIDEO_LIST_FAILED', error: `列不了 ${base}：${error?.code ?? error}`, root: base, items: [] }
  }
  const items = []
  let truncated = false
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!VIDEO_EXTENSIONS.includes(ext)) continue
    const file = path.join(base, entry.name)
    const st = statFile(file)
    if (!st || !st.isFile() || st.isSymbolicLink()) continue
    if (st.size > MAX_VIDEO_BYTES) continue
    const item = { name: entry.name, size: st.size, duration: 0, ext }
    if (typeof probe === 'function' || ffmpeg) {
      const probed = typeof probe === 'function' ? probe(file) : probeVideo(ffmpeg, file)
      if (probed?.ok) {
        item.duration = Number(probed.duration) || 0
        item.width = Number(probed.width) || 0
        item.height = Number(probed.height) || 0
        item.hasAudio = probed.hasAudio === true
      } else {
        item.probeError = probed?.error ?? '读不出时长'
      }
    }
    items.push(item)
    if (items.length >= Math.max(1, Number(limit) || MAX_LIST_ITEMS)) { truncated = true; break }
  }
  items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return { ok: true, root: base, items, truncated }
}

/** 同目录同名 sidecar：`.srt` → `.ass` → `.vtt`（只读、普通文件、不跟链接）。 */
export function findSidecar(videoFile) {
  const file = String(videoFile ?? '').trim()
  if (!file) return { ok: false, path: '', ext: '', error: '没有视频路径' }
  const dir = path.dirname(file)
  const stem = path.basename(file).replace(/\.[^./\\]+$/, '')
  for (const ext of ['srt', 'ass', 'vtt']) {
    const candidate = path.join(dir, `${stem}.${ext}`)
    const st = statFile(candidate)
    if (!st || !st.isFile() || st.isSymbolicLink()) continue
    return { ok: true, path: candidate, ext }
  }
  return { ok: false, path: '', ext: '', error: '没有同名 .srt/.ass/.vtt' }
}

/**
 * 本地视频展示信息：标题=文件名（不带扩展名）、UP/owner=本地。
 * @param {string} file
 * @param {{ffmpeg?:string, probe?:Function}} [opts]
 * @returns {{ok:boolean, title:string, owner:string, duration:number, width:number, height:number,
 *           hasAudio:boolean, size:number, file:string, error?:string}}
 */
export function localInfo(file, { ffmpeg = '', probe = null } = {}) {
  const target = String(file ?? '').trim()
  const title = target ? path.basename(target).replace(/\.[^./\\]+$/, '') : ''
  const st = statFile(target)
  const base = {
    ok: Boolean(target && st?.isFile()),
    title,
    owner: '本地',
    duration: 0,
    width: 0,
    height: 0,
    hasAudio: false,
    size: st?.isFile() ? st.size : 0,
    file: target,
  }
  if (!base.ok) return { ...base, ok: false, error: '本地视频不存在或不是普通文件' }
  if (typeof probe === 'function' || ffmpeg) {
    const probed = typeof probe === 'function' ? probe(target) : probeVideo(ffmpeg, target)
    if (probed?.ok) {
      return {
        ...base,
        duration: Number(probed.duration) || 0,
        width: Number(probed.width) || 0,
        height: Number(probed.height) || 0,
        hasAudio: probed.hasAudio === true,
      }
    }
    return { ...base, error: probed?.error ?? '读不出视频时长' }
  }
  return base
}
