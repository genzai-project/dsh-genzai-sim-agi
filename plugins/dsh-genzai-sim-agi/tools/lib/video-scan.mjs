/**
 * @file video-scan.mjs
 * @role 场景扫描的 ffmpeg 接线：本地探针（不依赖 ffprobe）+ 64×36/10fps rawvideo 流式扫描 + 超时回退。
 * @exports SCAN_WIDTH, SCAN_HEIGHT, SCAN_FPS, SCAN_TIMEOUT_MS, parseProbeText, probeVideo, scanVideo, sourceOf
 * @note 失败链：rawvideo（默认 120 秒）→ `select='gt(scene,0.3)'` 转场扫描（60 秒）→ 返回失败让调用方退回等间隔。
 *       只把分数留在内存（2 小时 10fps ≈ 7.2 万条），不留帧缓冲。
 *       探针解析参考 dsh-video-storyboard v0.8.1（Apache-2.0）的 probe 思路，按本代需要重写。
 */
import { spawn, spawnSync } from 'node:child_process'
import { inputArgs, scanScenes } from './frames.mjs'
import { cutsFromScoreList, frameScore, frameToHsv } from './scene-scan.mjs'

export const SCAN_WIDTH = 64
export const SCAN_HEIGHT = 36
export const SCAN_FPS = 10
export const SCAN_TIMEOUT_MS = 120000
const FALLBACK_TIMEOUT_MS = 60000

/** 普通路径 / {kind:'file'} / {kind:'url'} → frames.mjs 认识的 source。 */
export function sourceOf(source) {
  if (typeof source === 'string' && source.trim()) return { kind: 'file', file: source }
  return source
}

/**
 * 解析 `ffmpeg -i` 的 stderr。纯函数，方便离线测。
 * @returns {{duration:number, width:number, height:number, hasAudio:boolean}|null}
 */
export function parseProbeText(text) {
  const raw = String(text ?? '')
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(raw)
  if (!m) return null
  const duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  if (!(duration > 0)) return null
  const videoLine = raw.split(/\r?\n/).find((line) => /Stream #.*Video:/.test(line)) ?? ''
  const size = /(\d{2,5})x(\d{2,5})/.exec(videoLine)
  return {
    duration: Number(duration.toFixed(3)),
    width: size ? Number(size[1]) : 0,
    height: size ? Number(size[2]) : 0,
    hasAudio: /Stream #.*Audio:/.test(raw),
  }
}

/**
 * 本地视频探针：`ffmpeg -hide_banner -i <file>`。正常文件 ffmpeg 也常以 1 退出，只看 stderr 有没有 Duration。
 * @returns {{ok:true, duration:number, width:number, height:number, hasAudio:boolean, text:string}
 *          |{ok:false, code:string, error:string, text:string}}
 */
export function probeVideo(ffmpeg, file, { timeoutMs = 30000 } = {}) {
  let result
  try {
    result = spawnSync(ffmpeg, ['-hide_banner', '-i', String(file)], {
      encoding: 'utf8',
      timeout: Math.max(1000, Number(timeoutMs) || 30000),
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    })
  } catch (error) {
    return { ok: false, code: 'VIDEO_PROBE_FAILED', error: `ffmpeg -i 启动失败：${error?.message ?? error}`, text: '' }
  }
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
  const parsed = parseProbeText(text)
  if (!parsed) {
    return {
      ok: false,
      code: 'VIDEO_PROBE_FAILED',
      error: result.error?.code === 'ETIMEDOUT'
        ? `ffmpeg -i 超过 ${Math.round(timeoutMs / 1000)} 秒`
        : 'ffmpeg -i 没读到 Duration（不是视频，或文件读不了）',
      text,
    }
  }
  return { ok: true, ...parsed, text }
}

function statsOf(scores) {
  const sorted = scores.map((s) => s.score).sort((a, b) => a - b)
  const p90 = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.9)] : 0
  const sum = scores.reduce((n, s) => n + s.score, 0)
  return {
    frames: scores.length,
    maxScore: sorted.length ? sorted[sorted.length - 1] : 0,
    p90,
    meanScore: scores.length ? sum / scores.length : 0,
  }
}

function fallbackResult(ffmpeg, source, startedAt, notes, { seek = 0, span = 0 } = {}) {
  let scenes = null
  try {
    scenes = scanScenes(ffmpeg, source, {
      threshold: 0.3,
      timeoutMs: FALLBACK_TIMEOUT_MS,
      seek,
      span,
    })
  } catch { scenes = null }
  if (!scenes || !scenes.length) {
    return {
      ok: false,
      code: 'VIDEO_SCAN_FAILED',
      error: 'rawvideo 扫描失败/超时，转场扫描也没检出切点',
      mode: 'failed',
      notes: [...notes, 'rawvideo 与转场扫描都失败 → 调用方应退回等间隔'],
      elapsedMs: Date.now() - startedAt,
    }
  }
  const cuts = scenes.map((t) => ({ t, score: 0.3 }))
  return {
    ok: true,
    mode: 'fallback-transition',
    cuts,
    scores: [],
    threshold: 0.3,
    stats: { frames: scenes.length, cutCount: cuts.length, p90: 0, meanScore: 0 },
    notes: [...notes, `已退回转场扫描（select=gt(scene,0.3)，${cuts.length} 处）`],
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * 64×36 / 10fps rawvideo 流式扫描。
 *
 * `start`/`span`：窗口模式只解这一段（输入侧 `-ss` + 输出侧 `-t`），把省下的解码时间留在长片上；
 * 返回的 `cuts/scores` 时间仍加回窗口起点（绝对时间），调用方接口不变。
 *
 * @param {string} ffmpeg
 * @param {string|{kind:'file',file:string}|{kind:'url',url:string,headers:string}} source
 * @param {{start?:number,span?:number,duration?:number}} [opts]
 * @returns {Promise<{ok:boolean, mode:string, cuts:Array<{t:number,score:number}>, scores:Array<{t:number,score:number}>,
 *          threshold:number, stats:object, notes:string[], elapsedMs:number, code?:string, error?:string}>}
 */
export function scanVideo(ffmpeg, source, {
  width = SCAN_WIDTH,
  height = SCAN_HEIGHT,
  fps = SCAN_FPS,
  timeoutMs = SCAN_TIMEOUT_MS,
  threshold = 'auto',
  minGap,
  duration,
  start = 0,
  span = 0,
} = {}) {
  const startedAt = Date.now()
  const src = sourceOf(source)
  const w = Math.max(2, Math.round(Number(width) || SCAN_WIDTH))
  const h = Math.max(2, Math.round(Number(height) || SCAN_HEIGHT))
  const rate = Number(fps) > 0 ? Number(fps) : SCAN_FPS
  const seek = Math.max(0, Number(start) || 0)
  const spanSec = Number(span) > 0 ? Number(span) : 0
  const frameBytes = w * h * 3
  let args
  try {
    args = [
      '-hide_banner', '-loglevel', 'error',
      ...inputArgs(src, { seek }), ...(spanSec > 0 ? ['-t', spanSec.toFixed(3)] : []), '-an',
      '-vf', `scale=${w}:${h},fps=${rate},format=rgb24`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ]
  } catch (error) {
    return Promise.resolve({
      ok: false,
      code: 'VIDEO_SCAN_FAILED',
      error: `没有可用取源：${error?.message ?? error}`,
      mode: 'failed',
      cuts: [],
      scores: [],
      threshold: 0,
      stats: {},
      notes: ['取源参数构造失败'],
      elapsedMs: Date.now() - startedAt,
    })
  }
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let pending = Buffer.alloc(0)
    let prevHsv = null
    let frameIndex = 0
    const scores = []
    const notes = []
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    let child
    try {
      child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    } catch (error) {
      resolve({ ok: false, code: 'VIDEO_SCAN_FAILED', error: `ffmpeg 启动失败：${error?.message ?? error}`, mode: 'failed', cuts: [], scores: [], threshold: 0, stats: {}, notes: notes.concat('spawn 失败'), elapsedMs: Date.now() - startedAt })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      notes.push(`rawvideo 超过 ${Math.round(timeoutMs / 1000)} 秒`)
      try { child.kill('SIGKILL') } catch {}
    }, Math.max(1000, Number(timeoutMs) || SCAN_TIMEOUT_MS))

    const feed = (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      let offset = 0
      while (pending.length - offset >= frameBytes) {
        const rgb = pending.subarray(offset, offset + frameBytes)
        const hsv = frameToHsv(rgb)
        scores.push({ t: Number((frameIndex / rate).toFixed(4)), score: prevHsv ? Number(frameScore(prevHsv, hsv).toFixed(4)) : 0 })
        prevHsv = hsv
        frameIndex += 1
        offset += frameBytes
      }
      if (offset > 0) pending = Buffer.from(pending.subarray(offset))
    }

    child.stdout.on('data', feed)
    child.on('error', (error) => {
      finish({ ok: false, code: 'VIDEO_SCAN_FAILED', error: `ffmpeg 读取失败：${error?.message ?? error}`, mode: 'failed', cuts: [], scores, threshold: 0, stats: statsOf(scores), notes, elapsedMs: Date.now() - startedAt })
    })
    child.on('close', (code) => {
      if (settled) return
      if (timedOut || code !== 0 || frameIndex < 2) {
        if (!timedOut) notes.push(`rawvideo 退出码 ${code}（${frameIndex} 帧）`)
        const fb = fallbackResult(ffmpeg, src, startedAt, notes, { seek, span: spanSec })
        finish(fb)
        return
      }
      const dur = spanSec > 0 ? spanSec : (Number(duration) > 0 ? Number(duration) : frameIndex / rate)
      const result = cutsFromScoreList(scores, { duration: dur, fps: rate, threshold, minGap })
      const shift = (t) => Number((Number(t) + seek).toFixed(3))
      finish({
        ok: true,
        mode: 'rawvideo',
        cuts: result.cuts.map((c) => ({ ...c, t: shift(c.t) })),
        scores: seek > 0 ? scores.map((s) => ({ ...s, t: Number((s.t + seek).toFixed(4)) })) : scores,
        threshold: result.threshold,
        stats: { ...statsOf(scores), cutCount: result.cuts.length, duration: dur },
        notes,
        elapsedMs: Date.now() - startedAt,
      })
    })
  })
}
