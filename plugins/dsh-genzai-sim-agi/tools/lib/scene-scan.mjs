/**
 * @file scene-scan.mjs
 * @role 场景扫描纯函数：RGB→HSV、逐帧 HSV 差、速率法定阈值、峰值抑制、最短间隔、碎段合并。
 * @exports SCAN_W, SCAN_H, DEFAULT_FPS, MIN_CUT_SCORE, MIN_CUT_GAP, rgbToHsv, frameToHsv,
 *          frameScore, scoreFrames, cutBudget, autoThreshold, cutsFromScores, suppressCloseCuts,
 *          segmentsFromCuts, mergeShortSegments, cutsFromScoreList, detectCuts
 * @note 零 IO；ffmpeg 接线在 video-scan.mjs。算法吸收自参考项目 dsh-video-storyboard v0.8.1
 *       （Apache-2.0，https://github.com/SAOS-3624/dsh-video-storyboard）的 scan.js，已按本代口径简化。
 *       为什么纯函数：阈值/间隔可以拿同一份分数反复重判，测试不需要真视频。
 */

export const SCAN_W = 64
export const SCAN_H = 36
export const DEFAULT_FPS = 10
/** 与参考项目同口径：分数下限 12，低于它的"变化"不算切点。 */
export const MIN_CUT_SCORE = 12
export const MIN_CUT_GAP = 0.35

/** RGB(0–255) → HSV；H 由 0–360° 映射到 0–255，S/V 也是 0–255。 */
export function rgbToHsv(r, g, b) {
  const rn = (Number(r) || 0) / 255
  const gn = (Number(g) || 0) / 255
  const bn = (Number(b) || 0) / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const d = max - min
  let h = 0
  if (d > 0) {
    if (max === rn) h = ((gn - bn) / d) % 6
    else if (max === gn) h = (bn - rn) / d + 2
    else h = (rn - gn) / d + 4
    h *= 60
    if (h < 0) h += 360
  }
  return [(h / 360) * 255, max === 0 ? 0 : (d / max) * 255, max * 255]
}

/**
 * 整帧 RGB → HSV。out 可复用，避免每帧分配。
 * @param {Buffer|Uint8Array} rgb 长度 = 像素数 × 3
 * @param {Float32Array|null} out
 */
export function frameToHsv(rgb, out = null) {
  const pixels = Math.floor((rgb?.length ?? 0) / 3)
  const dst = out && out.length === pixels * 3 ? out : new Float32Array(pixels * 3)
  for (let i = 0, j = 0; i < pixels; i += 1, j += 3) {
    const [h, s, v] = rgbToHsv(rgb[j], rgb[j + 1], rgb[j + 2])
    dst[j] = h
    dst[j + 1] = s
    dst[j + 2] = v
  }
  return dst
}

/** 两帧 HSV 的三通道绝对差均值（H 用环形距离），0–255。 */
export function frameScore(prevHsv, curHsv) {
  if (!prevHsv || !curHsv) return 0
  const n = Math.min(prevHsv.length, curHsv.length)
  if (!(n >= 3)) return 0
  let sum = 0
  for (let i = 0; i + 2 < n; i += 3) {
    const dhRaw = Math.abs(prevHsv[i] - curHsv[i])
    const dh = Math.min(dhRaw, 255 - dhRaw)
    const ds = Math.abs(prevHsv[i + 1] - curHsv[i + 1])
    const dv = Math.abs(prevHsv[i + 2] - curHsv[i + 2])
    sum += (dh + ds + dv) / 3
  }
  return sum / (n / 3)
}

/**
 * 一串 RGB 帧 → 逐帧分数（首帧 0）。
 * @param {Array<Buffer|Uint8Array>} frames
 * @param {{fps?:number}} [opts]
 * @returns {Array<{t:number, score:number}>}
 */
export function scoreFrames(frames, { fps = DEFAULT_FPS } = {}) {
  const rate = Number(fps) > 0 ? Number(fps) : DEFAULT_FPS
  const out = []
  let prev = null
  for (let i = 0; i < (frames?.length ?? 0); i += 1) {
    const hsv = frameToHsv(frames[i])
    out.push({ t: Number((i / rate).toFixed(4)), score: prev ? Number(frameScore(prev, hsv).toFixed(4)) : 0 })
    prev = hsv
  }
  return out
}

/**
 * 这条片子该有多少刀、刀之间至少隔多久。
 * 计划口径：目标 ≈ min(帧数×25%, 时长/1.5s)；短于 60 秒的片目标间隔收紧到 0.5 秒。
 * @param {Array<{t:number,score:number}|number>} scores
 * @param {{duration?:number, minGap?:number}} [opts]
 */
export function cutBudget(scores, { duration, minGap } = {}) {
  const n = Array.isArray(scores) ? scores.length : 0
  const total = Number(duration) > 0 ? Number(duration) : n / DEFAULT_FPS
  const gap = Number(minGap) > 0 ? Number(minGap) : (total < 60 ? 0.5 : 1.5)
  const target = Math.max(1, Math.min(n * 0.25, total / gap))
  return { target, gap, total }
}

/** 升序数组里第一个 > v 的下标。 */
function upperBound(arr, v) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= v) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * 速率法自适应阈值：分数排序取第 (n-target) 位，下限 floor。
 * 并列分数会退到严格更小的值，避免「严格大于」把整批刀一起挡掉。
 */
export function autoThreshold(scores, { duration, minGap, floor = MIN_CUT_SCORE } = {}) {
  const list = Array.isArray(scores) ? scores.map((s) => Number(s?.score ?? s)).filter(Number.isFinite) : []
  if (!list.length) return floor
  const sorted = [...list].sort((a, b) => a - b)
  const n = sorted.length
  const { target } = cutBudget(list, { duration, minGap })
  const idx = Math.max(0, Math.min(n - 1, Math.floor(n - target)))
  let v = Math.floor(sorted[idx])
  if (n - upperBound(sorted, v) === 0 && idx > 0) {
    let j = upperBound(sorted, v) - 1
    while (j > 0 && sorted[j - 1] === sorted[j]) j -= 1
    v = sorted[Math.max(0, j - 1)]
  }
  return Math.max(Number(floor) || 0, v)
}

/** 按最小间隔做峰值抑制：撞车时留分数高的那一刀。 */
export function suppressCloseCuts(cuts, minGap = MIN_CUT_GAP) {
  const gap = Math.max(0, Number(minGap) || 0)
  const kept = []
  for (const cut of cuts) {
    const last = kept[kept.length - 1]
    if (last && cut.t - last.t < gap) {
      if (cut.score > last.score) kept[kept.length - 1] = cut
    } else {
      kept.push(cut)
    }
  }
  return kept
}

/**
 * 超阈值帧 → 切点事件（连续帧聚成一刀，取簇内最高分）→ 峰值抑制。
 * @param {Array<{t:number,score:number}>} scores
 */
export function cutsFromScores(scores, {
  threshold = MIN_CUT_SCORE,
  minGap = MIN_CUT_GAP,
  fps = DEFAULT_FPS,
  adaptive = true,
} = {}) {
  const list = Array.isArray(scores) ? scores : []
  if (!list.length) return []
  const step = 1 / (Number(fps) > 0 ? Number(fps) : DEFAULT_FPS)
  const th = Number(threshold)
  const above = list.filter((s) => Number(s.score) > th + 1e-6)
  if (!above.length) return []
  const events = []
  let lastT = -Infinity
  for (const s of above) {
    if (s.t - lastT > step * 1.5) events.push({ ...s })
    else if (s.score > events[events.length - 1].score) events[events.length - 1] = { ...s }
    lastT = s.t
  }
  let gap = Math.max(0, Number(minGap) || 0)
  if (adaptive && events.length >= 6 && gap > 0) {
    const gaps = events.slice(1).map((e, i) => e.t - events[i].t).sort((a, b) => a - b)
    const typical = gaps[Math.floor(gaps.length * 0.25)]
    if (typical > 0 && typical < gap) gap = Math.max(step * 1.2, typical * 0.8)
  }
  return suppressCloseCuts(events, gap)
    .map((c) => ({ t: Number(c.t.toFixed(2)), score: Number(Number(c.score).toFixed(2)) }))
}

/** 把短于 minGap 的段并进更短的那一侧邻居；首尾保持相接。 */
export function mergeShortSegments(segments, minGap = 1) {
  const out = (Array.isArray(segments) ? segments : []).map((s) => [Number(s[0]), Number(s[1])])
  const gap = Number(minGap) > 0 ? Number(minGap) : 0
  if (!gap) return out
  let guard = 0
  while (out.length > 1 && guard++ < 10000) {
    const idx = out.findIndex((s) => s[1] - s[0] < gap)
    if (idx === -1) break
    const left = idx > 0 ? out[idx - 1][1] - out[idx - 1][0] : Infinity
    const right = idx < out.length - 1 ? out[idx + 1][1] - out[idx + 1][0] : Infinity
    if (left <= right && idx > 0) out.splice(idx - 1, 2, [out[idx - 1][0], out[idx][1]])
    else if (right < left && idx < out.length - 1) out.splice(idx, 2, [out[idx][0], out[idx + 1][1]])
    else break
  }
  return out
}

/**
 * 切点 → 首尾相接的段；丢掉短于 minLen 的误检，再合并碎段。
 * @returns {Array<[number,number]>}
 */
export function segmentsFromCuts(duration, cuts, { minLen = 0.4, minGap = 1, from = 0 } = {}) {
  const dur = Number(duration) || 0
  if (!(dur > 0)) return []
  const start = Math.max(0, Number(from) || 0)
  const end = start + dur
  const inner = (Array.isArray(cuts) ? cuts : [])
    .map((c) => Number(c?.t ?? c))
    .filter((t) => Number.isFinite(t) && t > start + minLen && t < end - minLen)
    .sort((a, b) => a - b)
  const bounds = [start, ...inner, end]
  const segments = []
  for (let i = 0; i < bounds.length - 1; i += 1) {
    if (bounds[i + 1] - bounds[i] >= minLen) segments.push([bounds[i], bounds[i + 1]])
  }
  if (!segments.length) return [[start, end]]
  // 被丢掉的切点会留下空隙：把后一段并进前一段，保证首尾相接。
  const joined = [segments[0].slice()]
  for (let i = 1; i < segments.length; i += 1) {
    const prev = joined[joined.length - 1]
    if (Math.abs(segments[i][0] - prev[1]) < 1e-6) joined.push(segments[i].slice())
    else prev[1] = segments[i][1]
  }
  return mergeShortSegments(joined, minGap)
}

/**
 * 已有逐帧分数 → 切点/分段（video-scan 复用；不重复实现阈值）。
 */
export function cutsFromScoreList(scores, {
  duration,
  fps = DEFAULT_FPS,
  threshold = 'auto',
  minGap,
  floor = MIN_CUT_SCORE,
} = {}) {
  const list = Array.isArray(scores) ? scores : []
  const dur = Number(duration) > 0 ? Number(duration) : list.length / (Number(fps) > 0 ? Number(fps) : DEFAULT_FPS)
  const gap = Number(minGap) > 0 ? Number(minGap) : (dur < 60 ? 0.5 : 1.5)
  const used = threshold === 'auto'
    ? autoThreshold(list, { duration: dur, minGap: gap, floor })
    : Number(threshold)
  const cuts = cutsFromScores(list, { threshold: used, minGap: gap, fps })
  const segments = segmentsFromCuts(dur, cuts, { minLen: 0.4, minGap: gap })
  return { threshold: used, cuts, segments, duration: dur }
}

/**
 * 合成/真实帧数组 → 切点、分段与统计。纯函数（帧已在内存里）。
 */
export function detectCuts(frames, {
  fps = DEFAULT_FPS,
  duration,
  threshold = 'auto',
  minGap,
  floor = MIN_CUT_SCORE,
} = {}) {
  const scores = scoreFrames(frames, { fps })
  const dur = Number(duration) > 0 ? Number(duration) : scores.length / (Number(fps) > 0 ? Number(fps) : DEFAULT_FPS)
  const result = cutsFromScoreList(scores, { duration: dur, fps, threshold, minGap, floor })
  const sorted = scores.map((s) => s.score).sort((a, b) => a - b)
  const p90 = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.9)] : 0
  const sum = scores.reduce((n, s) => n + s.score, 0)
  return {
    ...result,
    scores,
    stats: {
      frames: scores.length,
      duration: dur,
      maxScore: sorted.length ? sorted[sorted.length - 1] : 0,
      p90,
      meanScore: scores.length ? sum / scores.length : 0,
    },
  }
}
