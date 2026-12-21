/**
 * @file storyboard-render.mjs
 * @role 分镜渲染：逐格取 raw 帧（cover 裁剪）→ Buffer 逐字节拼图（缝/底色/编号）→ ffmpeg 编码 JPEG/PNG。
 * @exports StoryboardError, SEAM, BACKGROUND, composeBoard, badgeScale, badgeLabel,
 *          sharpness, pickSharpest, extractFrameRaw, encodeBoard, renderStoryboard,
 *          ensureInsideShots, clock
 * @note 零图像库：不依赖 canvas/sharp/Pillow/fontconfig，只有 ffmpeg + Buffer。
 *       取帧用输入侧 `-ss`（直链走 Range，不下载整片）；每格只取 1 帧（默认段中点，`pick:'sharp'` 取 3 候选比拉普拉斯方差）。
 *       拼图思路（可变矩形 + 1px 缝 + 内置点阵编号）吸收自 dsh-video-storyboard v0.8.1（Apache-2.0）的
 *       sheet.js / frames.js，按本代接口重写：矩形来自 storyboard-plan 的 packRows，帧在取帧那一步就已裁成格大小。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { inputArgs } from './frames.mjs'
import { drawTextOutlined, fillRect, textHeight, textWidth } from './bitmap-font.mjs'
import { shotsRoot } from './shots-cache.mjs'

export class StoryboardError extends Error {
  constructor(message, { code = 'STORYBOARD_FAILED', stderr = '' } = {}) {
    super(message)
    this.name = 'StoryboardError'
    this.code = code
    this.stderr = String(stderr ?? '')
  }
}

/** 格子之间的缝（像素）。1px 足够分开相邻小格；2px 是上限（再宽就吃画面）。 */
export const SEAM = 1
/** 画布底色：深灰，不是纯黑（纯黑空白看起来像渲染失败）。 */
export const BACKGROUND = Object.freeze([18, 18, 20])
/** JPEG 默认质量（ffmpeg `-q:v`，越小越好；3 在 1.2MB 上限内够清）。 */
export const DEFAULT_QUALITY = 3

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(v) || 0)))

/** 普通路径 / `{kind:'file'}` ⇒ frames.mjs 认识的 source。 */
function toSource(source) {
  if (typeof source === 'string' && source.trim()) return { kind: 'file', file: source }
  return source
}

/**
 * 跑一次 ffmpeg：bin + args，可选 stdin 喂 Buffer；stdout/stderr 都收成 Buffer/字符串。
 * @returns {Promise<{stdout:Buffer, stderr:string}>}
 */
export function runFfmpeg(ffmpeg, args, { input = null, timeoutMs = 60000 } = {}) {
  const limit = Math.max(1000, Number(timeoutMs) || 60000)
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(new StoryboardError(`ffmpeg 启动失败：${error?.message ?? error}`, { code: 'STORYBOARD_FFMPEG_FAILED' }))
      return
    }
    const out = []
    let err = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      reject(new StoryboardError(`ffmpeg 超过 ${Math.round(limit / 1000)} 秒`, { code: 'STORYBOARD_TIMEOUT', stderr: err }))
    }, limit)
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => { err += chunk.toString() })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new StoryboardError(`ffmpeg 读取失败：${error?.message ?? error}`, { code: 'STORYBOARD_FFMPEG_FAILED' }))
    })
    child.on('close', (code) => {
      if (settled) return
      clearTimeout(timer)
      finish({ code, stdout: Buffer.concat(out), stderr: err })
    })
    if (input) child.stdin.end(input)
    else child.stdin.end()
  })
}

/**
 * 取一帧，返回 rawvideo rgb24（正好 w*h*3 字节）。
 *
 * 输入侧 `-ss` seek；`scale=w:h:force_original_aspect_ratio=increase,crop=w:h` 做 cover 裁切
 * （等比放大到铺满再居中裁，绝不变形）。直链沿用 frames.mjs 的 `-headers`。
 * 截断录制/末尾 seek 越界时 ffmpeg 会 exit 0 但 stdout 为空：往段起点退 0.5s 重试，别让一格拖垮整张图。
 *
 * @param {string} ffmpeg
 * @param {string|{kind:'file',file:string}|{kind:'url',url:string,headers:string}} source
 * @param {number} at 秒
 * @param {number} w
 * @param {number} h
 * @returns {Promise<{buffer:Buffer, width:number, height:number, at:number}>}
 */
export async function extractFrameRaw(ffmpeg, source, at, w, h, { timeoutMs = 45000, retries = 3 } = {}) {
  const width = Math.max(2, Math.round(Number(w) || 0))
  const height = Math.max(2, Math.round(Number(h) || 0))
  const need = width * height * 3
  const src = toSource(source)
  const base = Math.max(0, Number(at) || 0)
  const attempts = Math.max(1, Math.round(Number(retries) || 1))
  let last = { seek: base, bytes: 0, stderr: '' }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const seek = Math.max(0, base - attempt * 0.5)
    let args
    try {
      args = [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', seek.toFixed(3),
        ...inputArgs(src), '-an', '-sn',
        '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
      ]
    } catch (error) {
      throw new StoryboardError(`没有可用取源：${error?.message ?? error}`, { code: 'STORYBOARD_NO_SOURCE' })
    }
    const { stdout, stderr } = await runFfmpeg(ffmpeg, args, { timeoutMs })
    last = { seek, bytes: stdout.length, stderr }
    if (stdout.length >= need) {
      return { buffer: Buffer.from(stdout.subarray(0, need)), width, height, at: Number(seek.toFixed(3)) }
    }
    if (attempt === attempts - 1) break
  }
  const tail = String(last.stderr ?? '').trim().split('\n').slice(-2).join(' | ')
  throw new StoryboardError(
    `第 ${base.toFixed(2)}s 取帧失败（${last.bytes}/${need} 字节）`,
    { code: 'STORYBOARD_FRAME_FAILED', stderr: tail },
  )
}

/** 读 JPEG 的 SOF 宽高（pullFrameRaw 探尺寸兜底用；不依赖 ffprobe）。 */
function jpegSize(buffer) {
  const buf = buffer
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null
  for (let i = 2; i < buf.length - 8;) {
    if (buf[i] !== 0xff) { i += 1; continue }
    const marker = buf[i + 1]
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const len = buf.readUInt16BE(i + 2)
    if (!(len > 0)) return null
    i += 2 + len
  }
  return null
}

/** `ffmpeg -i <source>` 的 stderr 里读原生分辨率；拿不到返回 null（再走 JPEG 兜底）。 */
export async function probeNativeSize(ffmpeg, source, { timeoutMs = 20000 } = {}) {
  const src = toSource(source)
  let args
  try {
    args = ['-hide_banner', ...inputArgs(src)]
  } catch {
    return null
  }
  try {
    const { stderr } = await runFfmpeg(ffmpeg, args, { timeoutMs })
    const line = String(stderr ?? '').split(/\r?\n/).find((row) => /Stream #.*Video:/.test(row)) ?? ''
    const m = /(\d{2,5})x(\d{2,5})/.exec(line)
    if (!m) return null
    const width = Number(m[1])
    const height = Number(m[2])
    return width > 0 && height > 0 ? { width, height } : null
  } catch {
    return null
  }
}

/**
 * 取一帧「原生分辨率」raw 帧（P49-R2 单帧放大用）：上限 1920×1080，**只缩不放**。
 * 与 `extractFrameRaw` 的区别：不 cover 裁切、不放大 720p 源（计划 §2.2.2）。
 * 先 `ffmpeg -i` 读原生尺寸（1 次网络元数据）；读不到再拿一帧 JPEG 读 SOF 兜底。
 * @returns {Promise<{buffer:Buffer, width:number, height:number, at:number}>}
 */
export async function pullFrameRaw(ffmpeg, source, at, {
  maxWidth = 1920, maxHeight = 1080, timeoutMs = 45000, retries = 2,
} = {}) {
  const src = toSource(source)
  const base = Math.max(0, Number(at) || 0)
  const maxW = Math.max(2, Math.round(Number(maxWidth) || 1920))
  const maxH = Math.max(2, Math.round(Number(maxHeight) || 1080))
  const attempts = Math.max(1, Math.round(Number(retries) || 1))
  const native = await probeNativeSize(ffmpeg, src)
  let last = { bytes: 0, stderr: '' }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const seek = Math.max(0, base - attempt * 0.25)
    let target = null
    if (native) {
      const ratio = Math.min(maxW / native.width, maxH / native.height, 1)
      target = {
        width: Math.max(2, Math.floor((native.width * ratio) / 2) * 2),
        height: Math.max(2, Math.floor((native.height * ratio) / 2) * 2),
      }
    } else {
      let probeArgs
      try {
        probeArgs = [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', seek.toFixed(3), ...inputArgs(src), '-an', '-sn',
          '-vf', `scale=${maxW}:${maxH}:force_original_aspect_ratio=decrease`,
          '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-',
        ]
      } catch (error) {
        throw new StoryboardError(`没有可用取源：${error?.message ?? error}`, { code: 'STORYBOARD_NO_SOURCE' })
      }
      const probe = await runFfmpeg(ffmpeg, probeArgs, { timeoutMs })
      const size = jpegSize(probe.stdout)
      if (!size) continue
      target = {
        width: Math.max(2, size.width - (size.width % 2)),
        height: Math.max(2, size.height - (size.height % 2)),
      }
    }
    let rawArgs
    try {
      rawArgs = [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', seek.toFixed(3), ...inputArgs(src), '-an', '-sn',
        '-vf', `scale=${target.width}:${target.height}`,
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
      ]
    } catch (error) {
      throw new StoryboardError(`没有可用取源：${error?.message ?? error}`, { code: 'STORYBOARD_NO_SOURCE' })
    }
    const raw = await runFfmpeg(ffmpeg, rawArgs, { timeoutMs })
    last = { bytes: raw.stdout.length, stderr: raw.stderr }
    const need = target.width * target.height * 3
    if (raw.stdout.length >= need) {
      return {
        buffer: Buffer.from(raw.stdout.subarray(0, need)),
        width: target.width,
        height: target.height,
        at: Number(seek.toFixed(3)),
      }
    }
  }
  const tail = String(last.stderr ?? '').trim().split('\n').slice(-2).join(' | ')
  throw new StoryboardError(
    `第 ${base.toFixed(2)}s 取帧失败（${last.bytes} 字节）`,
    { code: 'STORYBOARD_FRAME_FAILED', stderr: tail },
  )
}

/** 整数倍字号：随格高/格宽走，最小 2 倍（5×7 的 scale2 = 10×14，缩过 JPEG 仍能认）。 */
export function badgeScale(cellW, cellH) {
  const byW = Math.floor((Number(cellW) || 0) / 90)
  const byH = Math.floor((Number(cellH) || 0) / 42)
  return Math.max(2, Math.min(5, Math.min(byW || 2, byH || 2)))
}

/** 格子里烧的文字：`index` / `index+time`（编号 + 格起点 mm:ss）/ 空串。 */
export function badgeLabel(rect, burn = 'index') {
  const index = Math.max(1, Math.round(Number(rect?.index) || 1))
  if (burn === 'none') return ''
  if (burn === 'index+time') return `${index} ${clock(rect?.from ?? 0)}`
  return String(index)
}

/** 秒 → `m:ss`（≥1 小时 `h:mm:ss`）。点阵只能画数字和 `:`。 */
export function clock(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

/** 把一格 raw 帧贴到画布 (x,y)，占 cw×ch；越界行列自动跳过。 */
function blitRect(dst, dstW, dstH, x, y, cw, ch, src, srcW = cw) {
  const rowBytes = cw * 3
  for (let row = 0; row < ch; row += 1) {
    const dy = y + row
    if (dy < 0 || dy >= dstH) continue
    const sStart = row * srcW * 3
    if (sStart + rowBytes > src.length) break
    const dStart = (dy * dstW + x) * 3
    const copyW = Math.max(0, Math.min(cw, dstW - x))
    if (copyW <= 0) continue
    src.copy(dst, dStart, sStart, sStart + copyW * 3)
  }
}

/**
 * 把已经取好的帧按可变矩形拼成一张画布（纯内存，逐字节 blit）。
 *
 * - 底色 `BACKGROUND`；格子之间留 `seams` 像素（默认 1，最大 2），缝里透出底色；
 * - 矩形/帧越界一律裁剪，不抛错；
 * - 编号用内置 5×7 点阵 + 黑描边，画在每格左上角；字号随格大小（≥2 倍），
 *   放不下时先缩字号、再退回只烧编号；
 * - `burn:'none'` 完全不画（测试/纯净截图用）。
 *
 * @param {{rects:Array<{x:number,y:number,w:number,h:number,index?:number,from?:number}>,
 *          width:number, height:number, frames:Array<Buffer|{buffer:Buffer,w?:number,h?:number}|null>,
 *          seams?:number, burn?:'index'|'index+time'|'none', background?:number[]}} opts
 * @returns {{buffer:Buffer, width:number, height:number, burned:number}}
 */
export function composeBoard({
  rects, width, height, frames = [], seams = SEAM, burn = 'index', background = BACKGROUND,
}) {
  const list = Array.isArray(rects) ? rects : []
  const W = Math.max(1, Math.round(Number(width) || 0))
  const H = Math.max(1, Math.round(Number(height) || 0))
  if (!W || !H) throw new StoryboardError('画布尺寸无效', { code: 'STORYBOARD_BAD_CANVAS' })
  const gap = Math.max(0, Math.min(2, Math.round(Number(seams) || 0)))
  const buf = Buffer.alloc(W * H * 3)
  const [br, bg, bb] = Array.isArray(background) && background.length === 3 ? background : BACKGROUND
  for (let i = 0; i < buf.length; i += 3) { buf[i] = br; buf[i + 1] = bg; buf[i + 2] = bb }

  // 第一轮：贴画面。缝留在右/下，缝里就是底色。
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i]
    const x = Math.max(0, Math.round(Number(r?.x) || 0))
    const y = Math.max(0, Math.round(Number(r?.y) || 0))
    const cw = Math.max(1, Math.round(Number(r?.w) || 0) - gap)
    const ch = Math.max(1, Math.round(Number(r?.h) || 0) - gap)
    const frame = frames[i]
    if (!frame) continue
    const src = Buffer.isBuffer(frame) ? frame : frame?.buffer
    if (!Buffer.isBuffer(src)) continue
    const srcW = Math.max(1, Math.round(Number(frame?.w) || cw))
    blitRect(buf, W, H, x, y, cw, ch, src, srcW)
  }

  // 第二轮：编号（单独一轮，否则后贴的格子会盖掉前一格伸出来的描边）。
  let burned = 0
  if (burn !== 'none') {
    for (const r of list) {
      const label0 = badgeLabel(r, burn)
      if (!label0) continue
      const x = Math.max(0, Math.round(Number(r?.x) || 0))
      const y = Math.max(0, Math.round(Number(r?.y) || 0))
      const cellW = Math.max(1, Math.round(Number(r?.w) || 0) - gap)
      const cellH = Math.max(1, Math.round(Number(r?.h) || 0) - gap)
      const room = Math.max(0, cellW - 4)
      let scale = badgeScale(cellW, cellH)
      // 放不下就缩字号（仍 ≥2），再放不下退回只烧编号。
      while (scale > 2 && textWidth(label0, scale) > room) scale -= 1
      let label = label0
      if (textWidth(label, scale) > room && burn === 'index+time') label = String(Math.max(1, Math.round(Number(r?.index) || 1)))
      if (!label || textWidth(label, scale) > room || textHeight(scale) > Math.max(1, cellH - 2)) continue
      drawTextOutlined(buf, W, H, label, x + 2, y + 2, scale)
      burned += 1
    }
  }
  return { buffer: buf, width: W, height: H, burned }
}

/** 拉普拉斯方差（越大越锐）。纯灰度，~10 万像素级，单帧 <10ms。 */
export function sharpness(buffer, width, height) {
  const W = Math.max(1, Math.round(Number(width) || 0))
  const H = Math.max(1, Math.round(Number(height) || 0))
  const n = W * H
  if (buffer.length < n * 3 || W < 3 || H < 3) return 0
  const gray = new Float32Array(n)
  for (let i = 0, p = 0; p < n; i += 3, p += 1) {
    gray[p] = 0.299 * buffer[i] + 0.587 * buffer[i + 1] + 0.114 * buffer[i + 2]
  }
  let sum = 0
  let sum2 = 0
  let count = 0
  for (let y = 1; y < H - 1; y += 1) {
    for (let x = 1; x < W - 1; x += 1) {
      const i = y * W + x
      const v = -4 * gray[i] + gray[i - 1] + gray[i + 1] + gray[i - W] + gray[i + W]
      sum += v
      sum2 += v * v
      count += 1
    }
  }
  if (!count) return 0
  const mean = sum / count
  return sum2 / count - mean * mean
}

/**
 * 段内取最锐的一帧：均匀取 candidates 个候选点，各抽一帧比拉普拉斯方差；单个候选失败不致命。
 * @returns {Promise<{buffer:Buffer, width:number, height:number, at:number, sharp:number}>}
 */
export async function pickSharpest({
  ffmpeg, source, at, from = 0, to = null, w, h, candidates = 3, timeoutMs = 45000,
}) {
  const start = Math.max(0, Number(from) || 0)
  const end = Number.isFinite(Number(to)) && Number(to) > start ? Number(to) : null
  const mid = Math.max(0, Number(at) || 0)
  const span = end ? (end - start) : Math.min(0.5, Math.max(0, mid - start || 0.5))
  const pad = Math.min(0.25, span / 3)
  const times = []
  if (candidates <= 1 || span < 0.1) {
    times.push(mid)
  } else {
    for (let i = 0; i < candidates; i += 1) {
      times.push(Math.max(0, mid - pad + (2 * pad * i) / (candidates - 1)))
    }
  }
  const settled = await Promise.allSettled(times.map(async (t) => {
    const frame = await extractFrameRaw(ffmpeg, source, t, w, h, { timeoutMs })
    return { ...frame, sharp: sharpness(frame.buffer, w, h) }
  }))
  const picked = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value)
  if (!picked.length) {
    const reason = settled.find((s) => s.status === 'rejected')?.reason
    throw reason instanceof Error
      ? reason
      : new StoryboardError(`第 ${mid.toFixed(2)}s 附近没有可读帧`, { code: 'STORYBOARD_FRAME_FAILED' })
  }
  return picked.reduce((best, cur) => (cur.sharp > best.sharp ? cur : best))
}

/**
 * 目标路径必须在 shots 根内（resolve 后比较，Windows 不区分大小写）。
 * 为什么死守：分镜图会经 MCP 回给角色，路径越界等于把任意目录写文件的口子开在工具里。
 * @returns {string} resolve 后的绝对路径
 */
export function ensureInsideShots(out, root = shotsRoot()) {
  const target = path.resolve(String(out ?? ''))
  const base = path.resolve(String(root ?? ''))
  if (!out || !root) throw new StoryboardError('输出路径/缓存根为空', { code: 'STORYBOARD_OUTSIDE_ROOT' })
  const norm = (v) => (process.platform === 'win32' ? v.toLowerCase() : v)
  const t = norm(target)
  const b = norm(base)
  if (t !== b && !t.startsWith(`${b}${path.sep}`)) {
    throw new StoryboardError(`分镜输出必须在缓存根内：${target} 不在 ${base} 下`, { code: 'STORYBOARD_OUTSIDE_ROOT' })
  }
  return target
}

/**
 * 把 RGB Buffer 编码成图片：JPEG（`-q:v quality`）或 PNG（按扩展名）。
 * @returns {Promise<{out:string, bytes:number, format:'jpeg'|'png'}>}
 */
export async function encodeBoard(buffer, width, height, out, {
  ffmpeg, quality = DEFAULT_QUALITY, root = shotsRoot(), timeoutMs = 60000, format = '', pixFmt = '',
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length !== width * height * 3) {
    throw new StoryboardError(`画布缓冲尺寸不对（${buffer?.length} ≠ ${width}x${height}x3）`, { code: 'STORYBOARD_BAD_BUFFER' })
  }
  if (!ffmpeg) throw new StoryboardError('没有 ffmpeg', { code: 'STORYBOARD_FFMPEG_FAILED' })
  const target = ensureInsideShots(out, root)
  const ext = String(format || path.extname(target)).toLowerCase()
  const isPng = ext === 'png' || ext === '.png'
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${Math.round(width)}x${Math.round(height)}`, '-i', '-',
    '-frames:v', '1',
  ]
  if (isPng) args.push('-vcodec', 'png')
  else args.push('-q:v', String(Math.max(1, Math.min(31, Math.round(Number(quality) || DEFAULT_QUALITY)))))
  if (pixFmt) args.push('-pix_fmt', String(pixFmt))
  args.push(target)
  const { code, stderr } = await runFfmpeg(ffmpeg, args, { input: buffer, timeoutMs })
  if (code !== 0) {
    throw new StoryboardError('分镜图编码失败', { code: 'STORYBOARD_ENCODE_FAILED', stderr: stderr.trim().split('\n').slice(-2).join(' | ') })
  }
  let bytes = 0
  try { bytes = fs.statSync(target).size } catch {}
  const head = Buffer.alloc(Math.min(8, bytes))
  if (bytes > 0) {
    const fd = fs.openSync(target, 'r')
    try { fs.readSync(fd, head, 0, head.length, 0) } finally { fs.closeSync(fd) }
  }
  const magicOk = isPng
    ? head.length >= 4 && head[0] === 0x89 && head.subarray(1, 4).toString() === 'PNG'
    : head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
  if (!bytes || !magicOk) {
    throw new StoryboardError(`分镜图编码产物无效（${bytes} 字节）`, { code: 'STORYBOARD_ENCODE_FAILED', stderr: stderr.slice(-200) })
  }
  return { out: target, bytes, format: isPng ? 'png' : 'jpeg' }
}

/**
 * P49-R3：`--hd` 超过 1.2MB 时降档重编码一次（1152 宽 / q=5）。
 * 产物是同目录 `<原名>-qs.jpg`，仍受 shots 根守门；仍超上限由调用方报 `STORYBOARD_TOO_LARGE`。
 * @returns {Promise<{out:string, bytes:number, width:number, height:number, format:'jpeg'}>}
 */
export async function reencodeDownscale(ffmpeg, file, {
  maxWidth = 1152, quality = 5, root = shotsRoot(), timeoutMs = 60000,
} = {}) {
  if (!ffmpeg) throw new StoryboardError('没有 ffmpeg', { code: 'STORYBOARD_FFMPEG_FAILED' })
  const src = ensureInsideShots(file, root)
  const base = path.basename(src).replace(/\.[^.]+$/, '')
  const out = ensureInsideShots(path.join(path.dirname(src), `${base}-qs.jpg`), root)
  const width = Math.max(320, Math.round(Number(maxWidth) || 1152))
  const q = Math.max(1, Math.min(31, Math.round(Number(quality) || 5)))
  const { code, stderr } = await runFfmpeg(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', src,
    '-vf', `scale=${width}:-2`, '-q:v', String(q), out,
  ], { timeoutMs })
  if (code !== 0) {
    throw new StoryboardError('分镜降档重编码失败', {
      code: 'STORYBOARD_ENCODE_FAILED', stderr: String(stderr ?? '').trim().split('\n').slice(-2).join(' | '),
    })
  }
  let buffer
  try { buffer = fs.readFileSync(out) } catch (error) {
    throw new StoryboardError(`降档产物读不到：${error?.message ?? error}`, { code: 'STORYBOARD_ENCODE_FAILED' })
  }
  const size = jpegSize(buffer)
  if (!buffer.length || buffer[0] !== 0xff || buffer[1] !== 0xd8 || !size) {
    throw new StoryboardError(`降档产物不是有效 JPEG（${buffer.length} 字节）`, { code: 'STORYBOARD_ENCODE_FAILED' })
  }
  return { out, bytes: buffer.length, width: size.width, height: size.height, format: 'jpeg' }
}

/** 一格的取帧时刻（帧回调 > 数字 > rect.frameAt > 段中点）。 */
export function atOf(rect, index, frameAt) {
  if (typeof frameAt === 'function') {
    const v = frameAt(rect, index)
    if (Number.isFinite(Number(v))) return Number(v)
  }
  if (frameAt != null && frameAt !== '' && Number.isFinite(Number(frameAt))) return Number(frameAt)
  if (rect?.frameAt != null && Number.isFinite(Number(rect.frameAt))) return Number(rect.frameAt)
  const from = Number(rect?.from) || 0
  const to = Number(rect?.to) || from
  return (from + to) / 2
}

/**
 * 一站式：按矩形逐格取帧 → 拼图 → 编码。
 *
 * @param {{source:object|string, width:number, height:number, rects:Array, ffmpeg:string,
 *          out:string, frameAt?:Function|number, pick?:'mid'|'sharp', burn?:string, seams?:number,
 *          quality?:number, root?:string, timeoutMs?:number, onCell?:Function}} opts
 * @returns {Promise<{out:string, bytes:number, width:number, height:number, format:string,
 *          pick:string, burn:string, cells:Array, elapsedMs:number}>}
 */
export async function renderStoryboard({
  source, width, height, rects, ffmpeg, out, frameAt = null, pick = 'mid', burn = 'index',
  seams = SEAM, quality = DEFAULT_QUALITY, root = shotsRoot(), timeoutMs = 45000, onCell = null,
  fallbackSources = [], onSlow = null,
} = {}) {
  const startedAt = Date.now()
  const list = Array.isArray(rects) ? rects : []
  if (!list.length) throw new StoryboardError('没有可渲染的格', { code: 'STORYBOARD_NO_CELLS' })
  const W = Math.max(1, Math.round(Number(width) || 0))
  const H = Math.max(1, Math.round(Number(height) || 0))
  const frames = []
  const cells = []
  // P49-R4：慢源兜底。主源失败后依次换 fallback；全失败就跳过该格（底色），不整单失败。
  const attemptSources = [source, ...(Array.isArray(fallbackSources) ? fallbackSources : [])]
  const retries = attemptSources.length > 1 ? 2 : 3
  for (let i = 0; i < list.length; i += 1) {
    const rect = list[i]
    const at = atOf(rect, i, frameAt)
    const cw = Math.max(2, Math.round(Number(rect?.w) || 0) - Math.max(0, Math.min(2, seams)))
    const ch = Math.max(2, Math.round(Number(rect?.h) || 0) - Math.max(0, Math.min(2, seams)))
    let frame = null
    let usedFallback = null
    let lastError = null
    for (const attemptSource of attemptSources) {
      try {
        frame = pick === 'sharp'
          ? await pickSharpest({ ffmpeg, source: attemptSource, at, from: rect?.from, to: rect?.to, w: cw, h: ch, timeoutMs })
          : await extractFrameRaw(ffmpeg, attemptSource, at, cw, ch, { timeoutMs, retries })
        if (attemptSource !== source) usedFallback = attemptSource
        break
      } catch (error) {
        lastError = error
      }
    }
    if (!frame) {
      frames.push(null)
      cells.push({ index: rect?.index ?? i + 1, at: Number(Number(at).toFixed(2)), w: cw, h: ch, sharp: null, skipped: true })
      if (typeof onSlow === 'function') onSlow({ index: rect?.index ?? i + 1, total: list.length, kind: 'skip', error: lastError })
      if (typeof onCell === 'function') onCell(i, rect, null)
      continue
    }
    if (usedFallback && typeof onSlow === 'function') {
      onSlow({
        index: rect?.index ?? i + 1, total: list.length, kind: 'fallback',
        qn: usedFallback.qn ?? null, error: lastError,
      })
    }
    frames.push({ buffer: frame.buffer, w: cw, h: ch })
    cells.push({ index: rect?.index ?? i + 1, at: Number(Number(frame.at).toFixed(2)), w: cw, h: ch, sharp: frame.sharp ?? null })
    if (typeof onCell === 'function') onCell(i, rect, frame)
  }
  const composed = composeBoard({ rects: list, width: W, height: H, frames, seams, burn })
  const encoded = await encodeBoard(composed.buffer, composed.width, composed.height, out, { ffmpeg, quality, root })
  return {
    ...encoded,
    width: composed.width,
    height: composed.height,
    pick,
    burn,
    cells,
    burned: composed.burned,
    skipped: cells.filter((cell) => cell.skipped).length,
    elapsedMs: Date.now() - startedAt,
  }
}
