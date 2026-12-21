/**
 * @file storyboard-plan.mjs
 * @role 分镜纯算法：token 估算、格数建议、密度、分格/吸附、档位、行打包、覆盖与可读性。
 * @exports IMAGE_PATCH, IMAGE_DOWNSAMPLE, IMAGE_CELL, IMAGE_FLOOR_AREA, IMAGE_FLOOR_TOKENS,
 *          IMAGE_TOKEN_CAP, MAX_CANVAS_SIDE, DEFAULT_CANVAS_WIDTH, DEFAULT_BUDGET, MAX_CANVAS_HEIGHT,
 *          MIN_CELL_W, MIN_CELL_H, MIN_CELL_SEC, STORYBOARD_PROFILES,
 *          imageTokens, suggestCells, buildDensity, allocateCells, mergeShortCells,
 *          assignTiers, packRows, coverage, readability, planStoryboard,
 *          chooseStoryboardProfile, shouldAutoDowngrade, downgradeProfile
 * @note 零 IO。token 口径按宿主 42px 计费网格（patch14 对齐 → 3:1 → rows×(cols+1)+2）；
 *       地板 544² 记 192（P47 计划口径，保守多报 8；参考项目在恰好 544² 时是 184）。
 *       分格/档位/打包思路吸收自参考项目 dsh-video-storyboard v0.8.1（Apache-2.0），已简化重写。
 *       R7：密度改为「1 + 有界切点/台词密度」（不再按均值把稀疏切点放大成尖峰），
 *       最小整格 1.0 秒（随时长自适应，短到放不下时才按 dur/count 收），杜绝普通内容碎格。
 */

export const IMAGE_PATCH = 14
export const IMAGE_DOWNSAMPLE = 3
export const IMAGE_CELL = IMAGE_PATCH * IMAGE_DOWNSAMPLE
export const IMAGE_FLOOR_AREA = 544 * 544
export const IMAGE_FLOOR_TOKENS = 192
export const IMAGE_TOKEN_CAP = 1024
export const MAX_CANVAS_SIDE = 1300

/** 默认画布：798 在 42px 网格上只占 19 列（每行少一个分隔 token），高度由格数/行数定。 */
export const DEFAULT_CANVAS_WIDTH = 798
/** 默认预算允许到约 640k（798×672=536k；超过 672 高才缩），R7 再按新旧对比定最终值。 */
export const DEFAULT_BUDGET = 640000
export const MAX_CANVAS_HEIGHT = 672
/** 正常格（tier 1/2）的可读下限：只够看构图；低于它要报警/降格。 */
export const NORMAL_MIN_W = 200
export const NORMAL_MIN_H = 112
/** 快切格（tier 4/8）允许到 100×56：只够看“换镜头”，输出要说明。 */
export const FAST_MIN_W = 100
export const FAST_MIN_H = 56
/** 兼容旧常量：整张图的最小格下限（快切档也按 100×56 收）。 */
export const MIN_CELL_W = FAST_MIN_W
export const MIN_CELL_H = FAST_MIN_H
/** 普通/中等节奏内容的最小整格时长（秒）。R7：短于此的格并给相邻格，避免 0.x 秒碎格。 */
export const MIN_CELL_SEC = 1.0
/** 密度尖峰上限：归一化后最多算 4 倍切点密度 / 3 倍台词密度，防止稀疏切点把整条时间轴吸干。 */
const DENSITY_CUT_CAP = 4
const DENSITY_WORD_CAP = 3

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0))
const ceilDiv = (v, d) => Math.floor((v + d - 1) / d)
const padToPatch = (px) => ceilDiv(px, IMAGE_PATCH) * IMAGE_PATCH
const gridCells = (px) => ceilDiv(Math.floor(padToPatch(px) / IMAGE_PATCH), IMAGE_DOWNSAMPLE)
const gridTokens = (rows, cols) => rows * (cols + 1) + 2

/**
 * 像素 → 估算 token。四组钉死值：798×450=222、800×450=233、544×544=192、1300×1300=994。
 * @returns {number}
 */
export function imageTokens(w, h) {
  let W = Math.round(Number(w) || 0)
  let H = Math.round(Number(h) || 0)
  if (!(W > 0 && H > 0)) return 0
  // 地板：计费时小于 544² 的图一律按 192 收；画得更小一分钱不省。
  if (W * H <= IMAGE_FLOOR_AREA) return IMAGE_FLOOR_TOKENS
  const direct = gridTokens(gridCells(H), gridCells(W))
  if (direct <= IMAGE_TOKEN_CAP) return direct
  // 超过 1024：按长宽比解出能塞进预算的最大网格（与宿主同口径的闭式解）。
  const aspect = H / W
  const idealW = Math.sqrt((IMAGE_TOKEN_CAP - 2) / aspect + 0.25) - 0.5
  let solvedW = Math.trunc(idealW)
  let solvedH = Math.trunc(idealW * aspect)
  if (solvedW < 1) { solvedW = 1; solvedH = Math.floor((IMAGE_TOKEN_CAP - 2) / 2) }
  else if (solvedH < 1) { solvedH = 1; solvedW = Math.floor((IMAGE_TOKEN_CAP - 2) / solvedH) - 1 }
  const scale = Math.min((solvedW * IMAGE_CELL) / W, (solvedH * IMAGE_CELL) / H)
  const bw = Math.trunc((W * scale) / IMAGE_PATCH) * IMAGE_PATCH
  const bh = Math.trunc((H * scale) / IMAGE_PATCH) * IMAGE_PATCH
  return Math.min(IMAGE_TOKEN_CAP, gridTokens(gridCells(bh), gridCells(bw)))
}

/**
 * 建议总格数：短片按秒数细、长片平缓增长；运动/切点密再多给。下限 4、上限 39。
 * 目标（R2-fix1 验收）：
 *   31s/p90 4.59/2 刀 → 4–6；47s/0.71/5 刀 → 6–9；
 *   30s 合成/7.83/7 刀 → 6–9；29:15/0.03/15 刀 → 16–24。
 */
export function suggestCells({ duration, motionP90 = 0, cuts = [] } = {}) {
  const dur = Math.max(0, Number(duration) || 0)
  if (!(dur > 0)) return 4
  let base
  if (dur <= 60) base = 4 + dur / 18
  else if (dur <= 600) base = 8 + (dur - 60) / 90
  else base = 14 + (dur - 600) / 600
  const motionBoost = 1 + 0.15 * clamp((Number(motionP90) - 3) / 10, 0, 1)
  const cutBoost = 1 + Math.min(0.15, ((Array.isArray(cuts) ? cuts.length : 0) / Math.max(dur, 1)) * 0.8)
  return Math.round(clamp(base * motionBoost * cutBoost, 4, 39))
}

/**
 * 切点密度 + 可选台词密度（0.1 秒粒度、箱型平滑）。
 * @param {{duration:number, cuts?:Array<number|{t:number}>, lines?:Array<{from:number,to:number,text:string}>,
 *          binSec?:number, smoothSec?:number}} opts
 */
export function buildDensity({ duration, cuts = [], lines = [], binSec = 0.1, smoothSec = 1 } = {}) {
  const dur = Math.max(0, Number(duration) || 0)
  const step = Number(binSec) > 0 ? Number(binSec) : 0.1
  const bins = Math.max(1, Math.ceil(dur / step))
  const cutCounts = new Array(bins).fill(0)
  for (const raw of Array.isArray(cuts) ? cuts : []) {
    const t = Number(raw?.t ?? raw)
    if (!Number.isFinite(t) || t < 0 || t >= dur) continue
    cutCounts[Math.min(bins - 1, Math.max(0, Math.floor(t / step)))] += 1
  }
  const wordChars = new Array(bins).fill(0)
  for (const line of Array.isArray(lines) ? lines : []) {
    const from = Math.max(0, Number(line?.from) || 0)
    const to = Math.min(dur, Number(line?.to) || 0)
    if (!(to > from)) continue
    const chars = [...String(line?.text ?? '')].length
    if (!chars) continue
    const i0 = Math.min(bins - 1, Math.max(0, Math.floor(from / step)))
    const i1 = Math.min(bins, Math.max(i0 + 1, Math.ceil(to / step)))
    const per = chars / (i1 - i0)
    for (let i = i0; i < i1; i += 1) wordChars[i] += per
  }
  const cutDensity = cutCounts.map((c) => c / step)
  const wordDensity = wordChars.map((c) => c / step)
  const mean = (arr) => arr.reduce((n, v) => n + v, 0) / Math.max(1, arr.length)
  const normalize = (arr) => {
    const m = mean(arr)
    return m > 0 ? arr.map((v) => v / m) : arr.map(() => 0)
  }
  const nc = normalize(cutDensity).map((v) => Math.min(DENSITY_CUT_CAP, v))
  const nw = normalize(wordDensity).map((v) => Math.min(DENSITY_WORD_CAP, v))
  // 基准 1 保证「没有切点/台词」时严格均匀，也让稀疏切点只形成有界的小峰（R7 碎格根因）。
  const density = nc.map((v, i) => 1 + 0.9 * v + 0.45 * nw[i])
  const smoothBins = Math.max(1, Math.round((Number(smoothSec) > 0 ? Number(smoothSec) : 1) / step))
  const smoothed = new Array(bins).fill(0)
  for (let i = 0; i < bins; i += 1) {
    const lo = Math.max(0, i - Math.floor(smoothBins / 2))
    const hi = Math.min(bins, lo + smoothBins)
    let sum = 0
    for (let k = lo; k < hi; k += 1) sum += density[k]
    smoothed[i] = sum / Math.max(1, hi - lo)
  }
  return { binSec: step, bins, duration: dur, cutDensity, wordDensity, density, smoothed }
}

function densityArray(density) {
  if (Array.isArray(density)) return density
  if (Array.isArray(density?.smoothed)) return density.smoothed
  if (Array.isArray(density?.density)) return density.density
  return []
}

/**
 * 在密度积分上等分 → 边界吸附真实切点（位移 ≤ 理想格长 30%）→ 严格递增。
 *
 * R7 最小格长：`max(1.0s, 理想格长×0.12)`。切点再密也不会把边界吸成 0.4 秒碎格；
 * 只有整段短到 n×1 秒都放不下时，才按 `dur/n` 收，保证仍有 n 个格。
 *
 * @returns {Array<{i:number, from:number, to:number}>}
 */
export function allocateCells({ duration, density, count, cuts = [], minLen = null, snapRatio = 0.3 } = {}) {
  const dur = Number(duration) || 0
  const n = Math.max(1, Math.round(Number(count) || 1))
  if (!(dur > 0)) return []
  const arr = densityArray(density)
  const bins = arr.length
  const step = bins > 0 ? dur / bins : dur
  const cum = new Array(bins + 1).fill(0)
  for (let i = 0; i < bins; i += 1) cum[i + 1] = cum[i] + Math.max(0, Number(arr[i]) || 0)
  const total = cum[bins]
  const timeAt = (mass) => {
    if (!(total > 0) || bins === 0) return (mass / (total || 1)) * dur
    const target = Math.max(0, Math.min(total, mass))
    let lo = 0
    let hi = bins
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cum[mid] <= target) lo = mid + 1
      else hi = mid
    }
    const idx = Math.max(1, lo)
    const before = cum[idx - 1]
    const within = Math.max(0, Math.min(1, (target - before) / Math.max(1e-9, cum[idx] - before)))
    return Math.min(dur, (idx - 1 + within) * step)
  }
  const cutTimes = (Array.isArray(cuts) ? cuts : [])
    .map((c) => Number(c?.t ?? c))
    .filter((t) => Number.isFinite(t) && t > 0 && t < dur)
    .sort((a, b) => a - b)
  const ideal = dur / n
  const wantedMin = Math.max(MIN_CELL_SEC, Number(minLen) || 0, ideal * 0.12)
  const minLenUsed = Math.min(wantedMin, ideal * 0.999)
  const snapLimit = Math.max(0.05, ideal * clamp(snapRatio, 0, 1))
  const bounds = [0]
  for (let k = 1; k < n; k += 1) {
    const idealT = timeAt((k * total) / n)
    let best = idealT
    let bestDist = snapLimit
    for (const t of cutTimes) {
      const d = Math.abs(t - idealT)
      if (d < bestDist) { best = t; bestDist = d }
    }
    const lo = bounds[k - 1] + minLenUsed
    const hi = dur - (n - k) * minLenUsed
    if (best < lo || best > hi) best = Math.max(lo, Math.min(hi, idealT))
    if (best <= bounds[k - 1]) best = bounds[k - 1] + minLenUsed
    bounds.push(best)
  }
  bounds.push(dur)
  const round2 = (v) => Number(v.toFixed(2))
  const rounded = bounds.map(round2)
  rounded[0] = 0
  rounded[rounded.length - 1] = round2(dur)
  const cells = []
  for (let i = 0; i < n; i += 1) {
    const from = rounded[i]
    const to = Math.max(from, rounded[i + 1])
    cells.push({ i: i + 1, from, to })
  }
  return cells
}

/**
 * 把短于 `minSec` 的整格并给相邻格（先并后格、再并前格），保证时间轴全覆盖、编号连续。
 * 正常内容在 `allocateCells` 阶段就不会产出短格；这里是四舍五入/极短窗口的兜底。
 * @returns {Array<{i:number, from:number, to:number}>} 新数组（不改输入）
 */
export function mergeShortCells(cells, { minSec = MIN_CELL_SEC, duration = 0 } = {}) {
  const min = Math.max(0, Number(minSec) || MIN_CELL_SEC)
  const list = (Array.isArray(cells) ? cells : [])
    .map((c) => ({ ...c, from: Number(c.from) || 0, to: Number(c.to) || 0 }))
    .filter((c) => c.to > c.from)
  if (!list.length) return []
  const out = []
  for (const cell of list) {
    const prev = out[out.length - 1]
    const shortPrev = prev && prev.to - prev.from < min - 1e-9
    const shortCur = cell.to - cell.from < min - 1e-9
    if (shortPrev) {
      // 前格太短：并到当前格（当前格吃下前格的开头）。
      out[out.length - 1] = { ...cell, from: prev.from }
    } else if (shortCur && prev) {
      // 当前格太短：并到前一格。
      prev.to = cell.to
    } else {
      out.push({ ...cell })
    }
  }
  const dur = Number(duration) || 0
  return out.map((c, i) => {
    const from = Number(c.from.toFixed(2))
    const to = Number((dur > 0 ? Math.min(dur, c.to) : c.to).toFixed(2))
    return { ...c, i: i + 1, from, to }
  })
}

/**
 * 按局部切点率给档位 1/2/4/8；本格 0 刀但平均分高（连续运镜/渐变）再 +2 档（×4，封顶 8）。
 *
 * 局部率取**本格中心 ±windowSec/2** 的窗口，而不是「本格内切点数 / 本格时长」：
 * 后者会让每个切点所在的短格都变成 1/8（1 刀 / 0.4s = 2.5 刀/秒），R2 dry-run 实测
 * 31 秒样片因此出现 29×16 的不可读小格。窗口率才反映「这一段是不是快剪」。
 */
export function assignTiers(cells, { cuts = [], scores = [], fps = 10, windowSec = 10, motionBoostScore = 18 } = {}) {
  const cutTimes = (Array.isArray(cuts) ? cuts : []).map((c) => Number(c?.t ?? c)).filter(Number.isFinite)
  const scoreList = Array.isArray(scores) ? scores : []
  const window = Math.max(1, Number(windowSec) || 10)
  return (Array.isArray(cells) ? cells : []).map((cell) => {
    const from = Number(cell.from) || 0
    const to = Number(cell.to) || from
    const center = (from + to) / 2
    const localCuts = cutTimes.filter((t) => t >= center - window / 2 && t < center + window / 2)
    const rate = localCuts.length / window
    let tier = rate < 0.3 ? 1 : rate < 0.8 ? 2 : rate < 1.5 ? 4 : 8
    let meanScore = 0
    let counted = 0
    for (const s of scoreList) {
      const t = Number(s?.t)
      if (!(t >= from && t < to)) continue
      meanScore += Number(s?.score) || 0
      counted += 1
    }
    meanScore = counted ? meanScore / counted : 0
    const inCell = cutTimes.filter((t) => t >= from && t < to)
    if (inCell.length === 0 && counted > 0 && meanScore >= motionBoostScore) tier = Math.min(8, tier * 4)
    return {
      ...cell,
      frameAt: Number(((from + to) / 2).toFixed(2)),
      cutCount: inCell.length,
      localCuts: localCuts.length,
      cutRate: Number(rate.toFixed(3)),
      meanScore: Number(meanScore.toFixed(2)),
      tier,
      factor: 1 / tier,
    }
  })
}

/**
 * 行打包：每格 16:9、行高取本行最高格、画布宽 ≤798、目标高 448–672、总像素预算默认 640k。
 *
 * 基准：`columns ≈ ceil(sqrt(count*9/16))`，`base = canvasWidth / columns`，tier=1 就是 base 宽，
 * tier 2/4/8 依次缩小；短于 120 秒的片优先 columns=2（31s/47s 的 200 宽正常格来自这里）。
 * 正常格（tier 1/2）低于 200×112 就降格到 1；快切格（tier 4/8）最小 100×56。
 * 高度超过 672 或面积超过 --budget 时才等比缩。
 *
 * @param {Array} cells assignTiers 的结果（至少含 from/to/tier）
 * @param {{canvasWidth?:number,budget?:number,maxHeight?:number,duration?:number}} [opts]
 */
export function packRows(cells, {
  canvasWidth = DEFAULT_CANVAS_WIDTH,
  budget = DEFAULT_BUDGET,
  maxHeight = MAX_CANVAS_HEIGHT,
  duration = 0,
  normalMinW = NORMAL_MIN_W,
  normalMinH = NORMAL_MIN_H,
  hdLayout = false,
  forceCanvasWidth = 0,
} = {}) {
  const canvasW = Math.max(64, Math.round(Number(canvasWidth) || DEFAULT_CANVAS_WIDTH))
  const areaBudget = Math.max(1, Math.round(Number(budget) || DEFAULT_BUDGET))
  const heightCap = Math.max(1, Math.round(Number(maxHeight) || MAX_CANVAS_HEIGHT))
  const minNormalW = Math.max(1, Math.round(Number(normalMinW) || NORMAL_MIN_W))
  const minNormalH = Math.max(1, Math.round(Number(normalMinH) || NORMAL_MIN_H))
  const forcedWidth = Math.max(0, Math.round(Number(forceCanvasWidth) || 0))
  const list = Array.isArray(cells) ? cells : []
  if (!list.length) {
    return {
      width: canvasW, height: 0, rows: [], cells: [], area: 0, scale: 1,
      minCellW: 0, minCellH: 0, minNormalW: 0, minNormalH: 0, minFastW: 0, minFastH: 0,
      columns: 0, overflow: false, tokens: 0, budget: areaBudget,
    }
  }
  const count = list.length
  const dur = Number(duration) > 0 ? Number(duration) : Number(list[list.length - 1]?.to) || 0
  // 默认：短片优先两列（base≈399）；长片按 square-ish 网格。
  // P49-R3-fix1：`hdLayout` 时只改列数——≤6 格 2 列（640×360），7–12 格 3 列（426×240），画布固定 1280 宽。
  const columns = Math.min(count, hdLayout
    ? (count <= 6 ? 2 : 3)
    : (dur > 0 && dur <= 120 ? 2 : Math.max(1, Math.ceil(Math.sqrt((count * 9) / 16)))))
  const rowCount = Math.max(1, Math.ceil(count / columns))
  // 让「所有格都是 tier1」时的高度不超过目标高；base 同时不超每列平均宽。
  const maxBaseForHeight = Math.ceil((Math.floor(heightCap / rowCount) * 16) / 9)
  const base = Math.max(1, Math.min(Math.floor(canvasW / columns), maxBaseForHeight))

  const prepared = list.map((cell) => {
    const assigned = [1, 2, 4, 8].includes(Number(cell.tier)) ? Number(cell.tier) : 1
    let sizeTier = assigned
    let w
    let h
    if (sizeTier >= 4) {
      w = Math.max(FAST_MIN_W, Math.round(base / sizeTier))
      h = Math.max(FAST_MIN_H, hdLayout ? Math.ceil((w * 9) / 16) : Math.floor((w * 9) / 16))
    } else {
      w = Math.max(1, Math.round(base / sizeTier))
      h = hdLayout ? Math.ceil((w * 9) / 16) : Math.floor((w * 9) / 16)
      // 正常格低于可读下限 → 降格到 1（放大），不再硬塞 1/2 小格。
      if (w < minNormalW || h < minNormalH) {
        sizeTier = 1
        w = Math.max(minNormalW, Math.round(base))
        h = Math.max(minNormalH, hdLayout ? Math.ceil((w * 9) / 16) : Math.floor((w * 9) / 16))
      }
    }
    return { cell, w, h, sizeTier }
  })

  const rawRows = []
  let row = { items: [], width: 0, height: 0 }
  for (const item of prepared) {
    if (row.items.length && row.width + item.w > canvasW) {
      rawRows.push(row)
      row = { items: [], width: 0, height: 0 }
    }
    row.items.push(item)
    row.width += item.w
    row.height = Math.max(row.height, item.h)
  }
  if (row.items.length) rawRows.push(row)
  const rawH = rawRows.reduce((n, r) => n + r.height, 0)
  const rawW = Math.max(...rawRows.map((r) => r.width))
  const rawArea = rawW * rawH
  let scale = Math.min(1, Math.sqrt(areaBudget / Math.max(1, rawArea)), heightCap / Math.max(1, rawH))
  if (!(scale > 0) || !Number.isFinite(scale)) scale = 1
  let width = Math.max(1, Math.floor(rawW * scale))
  let height = Math.max(1, Math.floor(rawH * scale))
  if (width * height > areaBudget) height = Math.max(1, Math.floor(areaBudget / width))
  if (height > heightCap) height = heightCap
  // P49-R3-fix1：HD 画布固定 1280 宽（3 列 426 = 1278，补 2px 底色，不拉伸格子）。
  if (forcedWidth > 0 && forcedWidth >= rawW) width = Math.min(canvasW, Math.max(width, forcedWidth))
  const scaleX = Math.min(scale, width / Math.max(1, rawW))
  const scaleY = height / Math.max(1, rawH)
  const outRows = []
  const outCells = []
  let yRaw = 0
  for (const [rowIndex, r] of rawRows.entries()) {
    const y = Math.round(yRaw * scaleY)
    const rowH = Math.max(1, Math.round(r.height * scaleY))
    let x = 0
    const indices = []
    for (const item of r.items) {
      const cw = Math.max(1, Math.round(item.w * scaleX))
      const ch = Math.max(1, Math.min(rowH, Math.round(item.h * scaleY)))
      const left = Math.min(width - 1, Math.max(0, x))
      const ww = Math.max(1, Math.min(cw, width - left))
      const index = outCells.length + 1
      outCells.push({
        ...item.cell,
        sizeTier: item.sizeTier,
        index,
        row: rowIndex + 1,
        col: indices.length + 1,
        x: left,
        y,
        w: ww,
        h: ch,
      })
      indices.push(index)
      x += cw
    }
    outRows.push({ y, height: rowH, cells: indices })
    yRaw += r.height
  }
  const normal = outCells.filter((c) => (c.sizeTier ?? 1) <= 2)
  const fast = outCells.filter((c) => (c.sizeTier ?? 1) >= 4)
  const minOf = (arr, key) => (arr.length ? Math.min(...arr.map((c) => c[key])) : 0)
  return {
    width,
    height,
    rows: outRows,
    cells: outCells,
    area: width * height,
    scale: Number(scale.toFixed(4)),
    minCellW: Math.min(...outCells.map((c) => c.w)),
    minCellH: Math.min(...outCells.map((c) => c.h)),
    minNormalW: minOf(normal, 'w'),
    minNormalH: minOf(normal, 'h'),
    minFastW: minOf(fast, 'w'),
    minFastH: minOf(fast, 'h'),
    columns,
    overflow: rawH > heightCap,
    tokens: imageTokens(width, height),
    budget: areaBudget,
  }
}

/** 时间轴覆盖：全覆盖、空隙、比例。 */
export function coverage(cells, { duration } = {}) {
  const list = (Array.isArray(cells) ? cells : [])
    .map((c) => ({ from: Number(c.from) || 0, to: Number(c.to) || 0 }))
    .filter((c) => c.to > c.from)
    .sort((a, b) => a.from - b.from)
  const dur = Number(duration) > 0 ? Number(duration) : (list.length ? list[list.length - 1].to : 0)
  const gaps = []
  let covered = 0
  let cursor = 0
  for (const c of list) {
    const from = Math.max(0, Math.min(dur, c.from))
    const to = Math.max(0, Math.min(dur, c.to))
    if (from - cursor > 0.05) gaps.push({ from: Number(cursor.toFixed(2)), to: Number(from.toFixed(2)) })
    covered += Math.max(0, to - from)
    cursor = Math.max(cursor, to)
  }
  if (dur - cursor > 0.05) gaps.push({ from: Number(cursor.toFixed(2)), to: Number(dur.toFixed(2)) })
  const ratio = dur > 0 ? Math.min(1, covered / dur) : 0
  return {
    covered: Number(covered.toFixed(2)),
    ratio: Number(ratio.toFixed(4)),
    gaps,
    complete: ratio >= 0.999 && gaps.length === 0,
  }
}

/**
 * 可读性分两级：
 *  - 正常格（tier 1/2）最小 ≥200×112（构图级）；
 *  - 快切格（tier 4/8）允许到 100×56，但只够看“换镜头”，输出要说明。
 * 返回 normalMinW/H、fastMinW/H、warn、note。
 */
export function readability({
  normalMinW = 0, normalMinH = 0, fastMinW = 0, fastMinH = 0,
} = {}) {
  const nw = Math.round(Number(normalMinW) || 0)
  const nh = Math.round(Number(normalMinH) || 0)
  const fw = Math.round(Number(fastMinW) || 0)
  const fh = Math.round(Number(fastMinH) || 0)
  const hasNormal = nw > 0 && nh > 0
  const hasFast = fw > 0 && fh > 0
  const normalOk = !hasNormal || (nw >= NORMAL_MIN_W && nh >= NORMAL_MIN_H)
  const fastOk = !hasFast || (fw >= FAST_MIN_W && fh >= FAST_MIN_H)
  const parts = []
  if (!normalOk) parts.push(`正常格 ${nw}x${nh} <${NORMAL_MIN_W}x${NORMAL_MIN_H}（低于构图可读下限，建议减少格数或 --full）`)
  if (!fastOk) parts.push(`快切格 ${fw}x${fh} <${FAST_MIN_W}x${FAST_MIN_H}（低于换镜头下限）`)
  return {
    ok: normalOk && fastOk,
    normalMinW: nw,
    normalMinH: nh,
    fastMinW: fw,
    fastMinH: fh,
    warn: parts.join('；'),
    note: hasFast ? '快切格只够看换镜头' : '',
  }
}

/**
 * 默认档位：按时长选「短片刻细 / 常规 / 长片收紧」。上限 12/20/24 格是**上限**，不是目标；
 * 实际格数仍由 `suggestCells` 按时长/运动给出。测量脚本用 profile 名记录“是否降档”。
 */
export const STORYBOARD_PROFILES = Object.freeze({
  detail: Object.freeze({ name: 'detail', maxCells: 12, budget: 640000, indexMaxChars: 8000, stripRows: 24, note: '短片：多给细节，格数仍按时长' }),
  standard: Object.freeze({ name: 'standard', maxCells: 20, budget: 640000, indexMaxChars: 8000, stripRows: 24, note: '常规：格数适中，预算 640k' }),
  long: Object.freeze({ name: 'long', maxCells: 24, budget: 480000, indexMaxChars: 8000, stripRows: 20, note: '长片：格数/预算收紧，避免图 token 膨胀' }),
})

/**
 * 按时长选默认档（纯函数）：≤90s detail、≤900s standard、更长 long。
 * 不看运动/切点是有意的——那些已经由 `suggestCells` 调格数，档位只定预算/清单上限。
 */
export function chooseStoryboardProfile({ duration } = {}) {
  const dur = Math.max(0, Number(duration) || 0)
  if (dur <= 90) return { ...STORYBOARD_PROFILES.detail }
  if (dur <= 900) return { ...STORYBOARD_PROFILES.standard }
  return { ...STORYBOARD_PROFILES.long }
}

/** 降一档（detail→standard→long→long）；自动降档时用。 */
export function downgradeProfile(profile) {
  const name = String(profile?.name ?? '')
  const from = STORYBOARD_PROFILES[name] ?? STORYBOARD_PROFILES.standard
  if (from.name === 'detail') return { ...STORYBOARD_PROFILES.standard }
  if (from.name === 'standard') return { ...STORYBOARD_PROFILES.long }
  return { ...STORYBOARD_PROFILES.long }
}

/**
 * 自动降档判定（纯函数）：新方案总 token 超过旧方案 1.5 倍且细节没有更多时才降。
 * `detailGain` 由测量者判断（格数/时间码/台词等是否真的多了）。
 */
export function shouldAutoDowngrade({ newTokens = 0, oldTokens = 0, detailGain = false } = {}) {
  const next = Number(newTokens) || 0
  const old = Number(oldTokens) || 0
  if (!(next > 0) || !(old > 0)) return false
  return !detailGain && next > old * 1.5
}

/**
 * 端到端规划：格数 → 密度 → 分格 → 短格合并 → 档位 → 打包 → 覆盖/可读性。
 * @returns {{count:number, cells:Array, rects:Array, rows:Array, pack:object,
 *            coverage:object, readability:object, tokens:number, width:number, height:number,
 *            density:object, mergedCells:number, shortCells:number}}
 */
export function planStoryboard({
  duration,
  cuts = [],
  lines = [],
  scores = [],
  motionP90 = 0,
  maxCells = 39,
  budget = DEFAULT_BUDGET,
  canvasWidth = DEFAULT_CANVAS_WIDTH,
  maxHeight = MAX_CANVAS_HEIGHT,
  normalMinW = NORMAL_MIN_W,
  normalMinH = NORMAL_MIN_H,
  hdLayout = false,
  forceCanvasWidth = 0,
} = {}) {
  const dur = Math.max(0, Number(duration) || 0)
  const cap = Math.max(1, Math.round(Number(maxCells) || 39))
  const wanted = Math.min(cap, Math.max(1, suggestCells({ duration: dur, motionP90, cuts })))
  const density = buildDensity({ duration: dur, cuts, lines })
  const allocated = allocateCells({ duration: dur, density, count: wanted, cuts })
  const merged = mergeShortCells(allocated, { minSec: MIN_CELL_SEC, duration: dur })
  const cells = assignTiers(merged, { cuts, scores, fps: 10 })
  const count = cells.length
  const shortCells = cells.filter((c) => c.to - c.from < MIN_CELL_SEC - 1e-9).length
  const pack = packRows(cells, {
    canvasWidth, budget, duration: dur, maxHeight, normalMinW, normalMinH, hdLayout, forceCanvasWidth,
  })
  const cov = coverage(cells, { duration: dur })
  const read = readability({
    normalMinW: pack.minNormalW,
    normalMinH: pack.minNormalH,
    fastMinW: pack.minFastW,
    fastMinH: pack.minFastH,
  })
  return {
    count,
    cells,
    rects: pack.cells,
    rows: pack.rows,
    pack,
    coverage: cov,
    readability: read,
    tokens: pack.tokens,
    width: pack.width,
    height: pack.height,
    density,
    mergedCells: Math.max(0, allocated.length - merged.length),
    shortCells,
  }
}
