/**
 * @file frames.mjs
 * @role 抽帧/拼图的 ffmpeg 薄封装：直链逐点 seek、九宫格、字幕带、字幕条、转场扫描。
 * @exports FrameError, inputArgs, scanScenes, extractFrame, extractFrames,
 *          tileFrames, subsBand, subsStrip
 * @note 直链用 `-headers` + `-ss`（输入侧 seek，走 Range，不下载整片）；
 *       本地文件直接 seek。所有调用都有超时，失败抛 FrameError（带 ffmpeg stderr）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export class FrameError extends Error {
  constructor(message, { stderr = '', exitCode = null } = {}) {
    super(message)
    this.name = 'FrameError'
    this.stderr = String(stderr ?? '')
    this.exitCode = exitCode
  }
}

function run(ffmpeg, args, { timeoutMs = 60000 } = {}) {
  try {
    execFileSync(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.max(1000, Number(timeoutMs) || 60000) })
    return { ok: true, stderr: '' }
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? '')
    if (error?.code === 'ETIMEDOUT' || /timed out/i.test(stderr)) {
      throw new FrameError(`ffmpeg 超过 ${Math.round(timeoutMs / 1000)} 秒`, { stderr, exitCode: error?.status ?? null })
    }
    throw new FrameError('ffmpeg 抽帧失败', { stderr, exitCode: error?.status ?? null })
  }
}

/** 输入侧参数：直链要带 Referer/UA（R1 实测只带这两个就够）；可选输入侧 `-ss`（窗口扫描用）。 */
export function inputArgs(source, { seek = null } = {}) {
  if (!source) throw new FrameError('没有取源')
  const at = Number(seek)
  const head = Number.isFinite(at) && at > 0 ? ['-ss', at.toFixed(3)] : []
  if (source.kind === 'url') return [...head, '-headers', String(source.headers ?? ''), '-i', source.url]
  return [...head, '-i', String(source.file)]
}

/**
 * 全片转场扫描；超时/失败返回 null（调用方退回纯等间隔）。
 * `seek`/`span` 给窗口模式：只扫这一段（时间加回窗口起点，返回值仍是绝对时间）。
 */
export function scanScenes(ffmpeg, source, {
  threshold = 0.3, timeoutMs = 90000, seek = null, span = null,
} = {}) {
  const sel = `select='gt(scene,${threshold})',metadata=print:file=-`
  const start = Math.max(0, Number(seek) || 0)
  const spanSec = Number(span)
  const spanArgs = Number.isFinite(spanSec) && spanSec > 0 ? ['-t', spanSec.toFixed(3)] : []
  try {
    const out = execFileSync(ffmpeg, [
      '-hide_banner', ...inputArgs(source, { seek: start }), ...spanArgs, '-vf', sel, '-an', '-f', 'null', '-',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1000, timeoutMs) })
    const times = [...out.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]) + start)
    return [...new Set(times)].filter((t) => t > 0.2).sort((a, b) => a - b)
  } catch {
    return null
  }
}

/** 抽一帧到 out。 */
export function extractFrame(ffmpeg, source, time, out, { timeoutMs = 45000 } = {}) {
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const t = Math.max(0, Number(time) || 0).toFixed(2)
  run(ffmpeg, ['-y', '-loglevel', 'error', '-ss', t, ...inputArgs(source), '-frames:v', '1', out], { timeoutMs })
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
    throw new FrameError(`第 ${t}s 那一帧没抽出来`)
  }
  return out
}

/** 一批时间点 → 一批文件（任一张失败就抛，方便上层判定"写盘失败/取源失败"）。 */
export function extractFrames(ffmpeg, source, times, dir, { prefix = 'f', timeoutMs = 45000, onFrame } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  return times.map((time, i) => {
    const file = path.join(dir, `${prefix}${String(i).padStart(2, '0')}.jpg`)
    const out = extractFrame(ffmpeg, source, time, file, { timeoutMs })
    if (typeof onFrame === 'function') onFrame(i, out)
    return out
  })
}

/** 九宫格：每格宽 width（默认 480 → 3×3 = 1440×810，R1 实测字能看清）。 */
export function tileFrames(ffmpeg, dir, prefix, count, cols, rows, out, { width = 480, timeoutMs = 60000 } = {}) {
  if (!count) throw new FrameError('没有帧可拼')
  run(ffmpeg, [
    '-y', '-loglevel', 'error',
    '-start_number', '0', '-i', path.join(dir, `${prefix}%02d.jpg`),
    '-vf', `scale=${width}:-1,tile=${cols}x${rows}`, '-frames:v', '1', out,
  ], { timeoutMs })
  if (!fs.existsSync(out)) throw new FrameError('九宫格没生成')
  return out
}

/** 字幕带（同一批帧裁底部 17% 再竖排）：讲解型视频里字幕就是全部信息量。
 *
 *  P47-R4：`band` 可覆盖裁剪范围（如 `[0.82, 0.98]` 给分镜字幕条）；不传时与旧行为逐字节一致。 */
export function subsBand(ffmpeg, dir, prefix, count, out, { width = 1280, band = null, timeoutMs = 90000 } = {}) {
  const crop = Array.isArray(band) && band.length === 2
    ? `crop=iw:ih*${(Number(band[1]) - Number(band[0])).toFixed(4)}:0:ih*${Number(band[0]).toFixed(4)}`
    : 'crop=iw:ih*0.17:0:ih*0.83'
  run(ffmpeg, [
    '-y', '-loglevel', 'error',
    '-start_number', '0', '-i', path.join(dir, `${prefix}%02d.jpg`),
    '-vf', `${crop},scale=${width}:-1,tile=1x${count}`, '-frames:v', '1', out,
  ], { timeoutMs })
  return fs.existsSync(out) ? out : null
}

/** 字幕条（更密的采样 + 裁底部 32%）：硬字幕/口播用。 */
export function subsStrip(ffmpeg, dir, prefix, count, out, { width = 1280, timeoutMs = 120000 } = {}) {
  run(ffmpeg, [
    '-y', '-loglevel', 'error',
    '-start_number', '0', '-i', path.join(dir, `${prefix}%02d.jpg`),
    '-vf', `crop=iw:ih*0.32:0:ih*0.57,scale=${width}:-1,tile=1x${count}`, '-frames:v', '1', out,
  ], { timeoutMs })
  return fs.existsSync(out) ? out : null
}
