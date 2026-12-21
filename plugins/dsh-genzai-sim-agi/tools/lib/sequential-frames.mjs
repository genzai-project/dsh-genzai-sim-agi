/**
 * @file sequential-frames.mjs
 * @role P49-R4 单次顺序取帧：一次 ffmpeg 解码窗口，用 select 挑出多个时间点，输出 raw rgb24 帧。
 * @exports SEQ_MIN_SPAN_SEC, SEQ_MAX_SPAN_SEC, SEQ_TIMEOUT_MS, SEQ_MAX_FRAMES,
 *          parseAvgFrameRate, probeAvgFrameRate, frameNumbersForTimes, buildSelectExpr,
 *          extractSequentialRaw, renderStoryboardSequential, renderStripSequential, resizeCover
 * @note 为什么单独拆：逐点 seek 每格/每行一次远程请求，慢 CDN 下单帧 30–45s（R1 实测 29min 窗口 414s）。
 *       顺序路径只解一遍窗口，用 `select='eq(n,N1)+…'` 一次吐 N 帧；板和字幕条各一次。
 *       窗口 >240s、本地文件、`--pick sharp`、帧数 >48、失败/超时 → 调用方回退逐点路径。
 *       帧号 = round((t-start)*fps)，fps 从 ffmpeg/ffprobe 的 avg_frame_rate 读，读不到按 30。
 */
import { inputArgs } from './frames.mjs'
import {
  runFfmpeg, probeNativeSize, SEAM, StoryboardError, atOf, composeBoard, encodeBoard, DEFAULT_QUALITY,
} from './storyboard-render.mjs'
import { shotsRoot } from './shots-cache.mjs'

/** 顺序路径只在「短片窗口」启用：>240s 整片逐点 seek，避免整片解码。 */
export const SEQ_MAX_SPAN_SEC = 240
/**
 * 下限：31s 默认样片的 SHEET/SUBS 必须逐字节回归（P49 门禁），所以 ≤31s 仍走原逐点路径。
 * 32s 起在没有回归包袱的片子上享受顺序取帧。
 */
export const SEQ_MIN_SPAN_SEC = 32
/** 单次顺序解码的硬超时（计划 §3.6）。 */
export const SEQ_TIMEOUT_MS = 180000
/** 单次 select 的帧数上限（计划 §3.6）。 */
export const SEQ_MAX_FRAMES = 48

function toSource(source) {
  if (typeof source === 'string' && source.trim()) return { kind: 'file', file: source }
  return source
}

/**
 * 从 ffmpeg `-i` stderr 或 ffprobe 文本里读 avg_frame_rate（纯函数）。
 * 支持 `avg_frame_rate=30000/1001` 与 ffmpeg 人类行 `29.97 fps`；读不到返回 0。
 * @returns {number}
 */
export function parseAvgFrameRate(text) {
  const raw = String(text ?? '')
  let m = /avg_frame_rate=(\d+)\/(\d+)/.exec(raw)
  if (m) {
    const num = Number(m[1])
    const den = Number(m[2])
    if (num > 0 && den > 0) return num / den
  }
  m = /(?:^|[\s,])(\d+(?:\.\d+)?)\s*fps\b/i.exec(raw)
  if (m) {
    const n = Number(m[1])
    if (n > 0) return n
  }
  m = /(?:r_frame_rate|avg_frame_rate)=(\d+)\/(\d+)/.exec(raw)
  if (m) {
    const num = Number(m[1])
    const den = Number(m[2])
    if (num > 0 && den > 0) return num / den
  }
  return 0
}

/** 跑一次 `ffmpeg -i` 读 fps；失败/读不到按计划回 30。 */
export async function probeAvgFrameRate(ffmpeg, source, { timeoutMs = 20000 } = {}) {
  let args
  try {
    args = ['-hide_banner', ...inputArgs(toSource(source))]
  } catch {
    return 30
  }
  try {
    const { stderr } = await runFfmpeg(ffmpeg, args, { timeoutMs })
    return parseAvgFrameRate(stderr) || 30
  } catch {
    return 30
  }
}

/**
 * 时间点 → 帧号（窗口相对，帧号 = round((t-start)*fps)）。
 * `entries` 与入参一一对应；`numbers` 是去重升序的帧号（同一帧只解一次）。
 * @returns {{fps:number, numbers:number[], entries:Array<{t:number|null,n:number}>}}
 */
export function frameNumbersForTimes(times = [], { start = 0, span = 0, fps = 30 } = {}) {
  const rate = Number(fps) > 0 ? Number(fps) : 30
  const begin = Math.max(0, Number(start) || 0)
  const duration = Number(span) > 0 ? Number(span) : 0
  const maxLocal = duration > 0 ? Math.max(0, duration - 1 / rate) : Infinity
  const entries = []
  for (const raw of Array.isArray(times) ? times : []) {
    const t = Number(raw)
    if (!Number.isFinite(t)) {
      entries.push({ t: null, n: -1 })
      continue
    }
    const local = Math.max(0, Math.min(maxLocal, t - begin))
    entries.push({ t, n: Math.max(0, Math.round(local * rate)) })
  }
  const numbers = [...new Set(entries.filter((e) => e.n >= 0).map((e) => e.n))].sort((a, b) => a - b)
  return { fps: rate, numbers, entries }
}

/** 帧号 → ffmpeg select 表达式；空数组返回空串。纯函数。 */
export function buildSelectExpr(numbers = []) {
  const list = [...new Set((Array.isArray(numbers) ? numbers : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b)
  if (!list.length) return ''
  return `select='${list.map((n) => `eq(n,${n})`).join('+')}'`
}

/**
 * 一次 ffmpeg 解出窗口内多个时间点的 raw rgb24 帧。
 *
 * 参数 `start/span` 是窗口绝对起点与时长（字幕条/板共用同一次窗口语义）；`times` 是绝对秒。
 * 输出尺寸 W×H 固定；调用方对更大的格直接用，对更小的格再 `resizeCover`。
 *
 * @returns {Promise<{ok:true, frames:Buffer[], width:number, height:number, fps:number,
 *          numbers:number[], frameFor:(t:number)=>Buffer|null, elapsedMs:number}
 *          |{ok:false, code:string, error:string, stderr?:string}>}
 */
export async function extractSequentialRaw({
  ffmpeg, source, start = 0, span = 0, times = [], width, height,
  fps = 0, timeoutMs = SEQ_TIMEOUT_MS, maxFrames = SEQ_MAX_FRAMES,
} = {}) {
  const startedAt = Date.now()
  const W = Math.max(2, Math.round(Number(width) || 0))
  const H = Math.max(2, Math.round(Number(height) || 0))
  if (!W || !H) return { ok: false, code: 'SEQ_BAD_SIZE', error: '顺序取帧没给输出尺寸' }
  if (!Array.isArray(times) || !times.length) {
    return { ok: false, code: 'SEQ_NO_TIMES', error: '没有需要取帧的时间点' }
  }
  const begin = Math.max(0, Number(start) || 0)
  const spanSec = Number(span) > 0 ? Number(span) : 0
  const rate = Number(fps) > 0 ? Number(fps) : await probeAvgFrameRate(ffmpeg, source)
  const mapping = frameNumbersForTimes(times, { start: begin, span: spanSec, fps: rate })
  if (!mapping.numbers.length) {
    return { ok: false, code: 'SEQ_NO_FRAMES', error: '时间点都落在窗口外' }
  }
  if (mapping.numbers.length > Math.max(1, Number(maxFrames) || SEQ_MAX_FRAMES)) {
    return {
      ok: false,
      code: 'SEQ_TOO_MANY_FRAMES',
      error: `需要 ${mapping.numbers.length} 帧 > 上限 ${maxFrames}`,
    }
  }
  const select = buildSelectExpr(mapping.numbers)
  let args
  try {
    args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...inputArgs(toSource(source), { seek: begin }),
      ...(spanSec > 0 ? ['-t', spanSec.toFixed(3)] : []),
      '-an', '-sn',
      '-vf', `${select},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`,
      '-vsync', '0', '-frames:v', String(mapping.numbers.length),
      '-s', `${W}x${H}`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ]
  } catch (error) {
    return { ok: false, code: 'SEQ_NO_SOURCE', error: `没有可用取源：${error?.message ?? error}` }
  }
  let stdout
  let stderr = ''
  try {
    ;({ stdout, stderr } = await runFfmpeg(ffmpeg, args, { timeoutMs }))
  } catch (error) {
    return { ok: false, code: 'SEQ_TIMEOUT', error: String(error?.message ?? error), stderr: String(error?.stderr ?? '') }
  }
  const need = W * H * 3
  const frameCount = Math.floor(stdout.length / need)
  if (frameCount < mapping.numbers.length) {
    return {
      ok: false,
      code: 'SEQ_FRAME_SHORT',
      error: `只拿到 ${frameCount}/${mapping.numbers.length} 帧（窗口末尾/seek 越界）`,
      stderr,
    }
  }
  const frames = []
  for (let i = 0; i < mapping.numbers.length; i += 1) {
    frames.push(stdout.subarray(i * need, (i + 1) * need))
  }
  const position = new Map(mapping.numbers.map((n, i) => [n, i]))
  const frameFor = (t) => {
    const one = frameNumbersForTimes([t], { start: begin, span: spanSec, fps: rate })
    const n = one.numbers[0]
    return position.has(n) ? frames[position.get(n)] : null
  }
  return {
    ok: true,
    frames,
    width: W,
    height: H,
    fps: rate,
    numbers: mapping.numbers,
    frameFor,
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * 把 max 尺寸的帧缩到某一格的大小（cover 裁切 + 面积平均缩小）。纯内存，无图像库。
 * 顺序路径先按「最大格」解一次，小格从同一帧裁/缩，避免第二次远程 seek。
 */
export function resizeCover(srcBuffer, srcW, srcH, dstW, dstH) {
  const sW = Math.max(1, Math.round(Number(srcW) || 0))
  const sH = Math.max(1, Math.round(Number(srcH) || 0))
  const W = Math.max(1, Math.round(Number(dstW) || 0))
  const H = Math.max(1, Math.round(Number(dstH) || 0))
  if (W === sW && H === sH) return srcBuffer
  const dstAspect = W / H
  let cropW = sW
  let cropH = sH
  if (sW / sH > dstAspect) cropW = Math.max(1, Math.round(sH * dstAspect))
  else cropH = Math.max(1, Math.round(sW / dstAspect))
  const x0 = Math.max(0, Math.floor((sW - cropW) / 2))
  const y0 = Math.max(0, Math.floor((sH - cropH) / 2))
  const out = Buffer.alloc(W * H * 3)
  if (W <= cropW && H <= cropH) {
    for (let dy = 0; dy < H; dy += 1) {
      const sy0 = y0 + Math.floor((dy * cropH) / H)
      const sy1 = Math.max(sy0 + 1, y0 + Math.floor(((dy + 1) * cropH) / H))
      for (let dx = 0; dx < W; dx += 1) {
        const sx0 = x0 + Math.floor((dx * cropW) / W)
        const sx1 = Math.max(sx0 + 1, x0 + Math.floor(((dx + 1) * cropW) / W))
        let r = 0
        let g = 0
        let b = 0
        let n = 0
        for (let sy = sy0; sy < sy1 && sy < sH; sy += 1) {
          const row = sy * sW * 3
          for (let sx = sx0; sx < sx1 && sx < sW; sx += 1) {
            const i = row + sx * 3
            r += srcBuffer[i]
            g += srcBuffer[i + 1]
            b += srcBuffer[i + 2]
            n += 1
          }
        }
        const o = (dy * W + dx) * 3
        if (n > 0) {
          out[o] = Math.round(r / n)
          out[o + 1] = Math.round(g / n)
          out[o + 2] = Math.round(b / n)
        }
      }
    }
    return out
  }
  // 兜底（正常不会发生）：最近邻放大。
  for (let dy = 0; dy < H; dy += 1) {
    const sy = y0 + Math.min(cropH - 1, Math.floor((dy * cropH) / H))
    for (let dx = 0; dx < W; dx += 1) {
      const sx = x0 + Math.min(cropW - 1, Math.floor((dx * cropW) / W))
      const si = (sy * sW + sx) * 3
      const o = (dy * W + dx) * 3
      out[o] = srcBuffer[si]
      out[o + 1] = srcBuffer[si + 1]
      out[o + 2] = srcBuffer[si + 2]
    }
  }
  return out
}

/**
 * 顺序路径渲染分镜板：一次 ffmpeg 出「每格中点」的帧 → 小格 resizeCover → composeBoard → encodeBoard。
 * 失败抛 `STORYBOARD_SEQUENTIAL_FAILED`，调用方回退 `renderStoryboard` 并打 `SLOW: sequential-fallback`。
 */
export async function renderStoryboardSequential({
  source, width, height, rects, ffmpeg, out, frameAt = null, burn = 'index', seams = SEAM,
  quality = DEFAULT_QUALITY, root = shotsRoot(), timeoutMs = SEQ_TIMEOUT_MS, onCell = null,
  start = null, span = null, fps = 0,
} = {}) {
  const startedAt = Date.now()
  const list = Array.isArray(rects) ? rects : []
  if (!list.length) throw new StoryboardError('没有可渲染的格', { code: 'STORYBOARD_NO_CELLS' })
  const W = Math.max(1, Math.round(Number(width) || 0))
  const H = Math.max(1, Math.round(Number(height) || 0))
  const times = list.map((rect, i) => atOf(rect, i, frameAt))
  const begin = start != null && Number.isFinite(Number(start))
    ? Math.max(0, Number(start))
    : Math.max(0, Math.min(...times))
  const spanSec = span != null && Number(span) > 0
    ? Number(span)
    : Math.max(1 / 30, Math.max(...times) - begin + 1 / 30)
  const meta = list.map((rect) => ({
    cw: Math.max(2, Math.round(Number(rect?.w) || 0) - Math.max(0, Math.min(2, seams))),
    ch: Math.max(2, Math.round(Number(rect?.h) || 0) - Math.max(0, Math.min(2, seams))),
  }))
  const maxW = Math.max(...meta.map((m) => m.cw))
  const maxH = Math.max(...meta.map((m) => m.ch))
  const raw = await extractSequentialRaw({
    ffmpeg, source, start: begin, span: spanSec, times, width: maxW, height: maxH,
    fps, timeoutMs,
  })
  if (!raw.ok) {
    throw new StoryboardError(`顺序取帧失败：${raw.error}`, {
      code: 'STORYBOARD_SEQUENTIAL_FAILED', stderr: raw.stderr ?? '',
    })
  }
  const frames = []
  const cells = []
  for (let i = 0; i < list.length; i += 1) {
    const rect = list[i]
    const m = meta[i]
    const sourceFrame = raw.frameFor(times[i])
    if (!sourceFrame) {
      throw new StoryboardError(`顺序取帧缺少第 ${i + 1} 格`, { code: 'STORYBOARD_SEQUENTIAL_FAILED' })
    }
    const buffer = (m.cw === raw.width && m.ch === raw.height)
      ? sourceFrame
      : resizeCover(sourceFrame, raw.width, raw.height, m.cw, m.ch)
    frames.push({ buffer, w: m.cw, h: m.ch })
    cells.push({ index: rect?.index ?? i + 1, at: Number(Number(times[i]).toFixed(2)), w: m.cw, h: m.ch })
    if (typeof onCell === 'function') onCell(i, rect, { buffer, at: times[i] })
  }
  const composed = composeBoard({ rects: list, width: W, height: H, frames, seams, burn })
  const encoded = await encodeBoard(composed.buffer, composed.width, composed.height, out, { ffmpeg, quality, root })
  return {
    ...encoded,
    width: composed.width,
    height: composed.height,
    pick: 'mid',
    burn,
    cells,
    burned: composed.burned,
    skipped: 0,
    sequential: true,
    fps: raw.fps,
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * 顺序路径字幕条：一次 ffmpeg 出「字幕行中点」的帧（1280 宽）→ 逐帧裁底部 band → 竖排 → JPEG。
 * 与旧 `subsBand` 的口径一致（crop 底部 16%，宽 1280），只是取帧从 N 次远程 seek 变成一次。
 */
export async function renderStripSequential({
  ffmpeg, source, start = 0, span = 0, times = [], width = 1280, band = [0.82, 0.98],
  out, root = shotsRoot(), quality = DEFAULT_QUALITY, timeoutMs = SEQ_TIMEOUT_MS, fps = 0,
} = {}) {
  const W = Math.max(2, Math.round(Number(width) || 1280))
  const native = await probeNativeSize(ffmpeg, source)
  const H = native && native.width > 0
    ? Math.max(2, Math.round((native.height * W) / native.width / 2) * 2)
    : 720
  const raw = await extractSequentialRaw({
    ffmpeg, source, start, span, times, width: W, height: H, fps, timeoutMs,
  })
  if (!raw.ok) {
    throw new StoryboardError(`字幕条顺序取帧失败：${raw.error}`, {
      code: 'STORYBOARD_SEQUENTIAL_FAILED', stderr: raw.stderr ?? '',
    })
  }
  const topRatio = Math.min(0.99, Math.max(0, Number(band?.[0] ?? 0.82)))
  const bottomRatio = Math.min(1, Math.max(topRatio, Number(band?.[1] ?? 0.98)))
  const top = Math.min(H - 2, Math.round(H * topRatio))
  const bottom = Math.max(top + 1, Math.min(H, Math.round(H * bottomRatio)))
  const rowH = bottom - top
  const count = times.length
  const bandBuf = Buffer.alloc(W * rowH * count * 3)
  for (let i = 0; i < count; i += 1) {
    const frame = raw.frameFor(times[i])
    if (!frame) {
      throw new StoryboardError(`字幕条第 ${i + 1} 行没取到帧`, { code: 'STORYBOARD_SEQUENTIAL_FAILED' })
    }
    for (let row = 0; row < rowH; row += 1) {
      const srcStart = (top + row) * W * 3
      const dstStart = (i * rowH + row) * W * 3
      frame.copy(bandBuf, dstStart, srcStart, srcStart + W * 3)
    }
  }
  const encoded = await encodeBoard(bandBuf, W, rowH * count, out, {
    ffmpeg, quality, root, pixFmt: 'yuvj420p',
  })
  return {
    ...encoded,
    width: W,
    height: rowH * count,
    rows: count,
    sequential: true,
    fps: raw.fps,
  }
}
