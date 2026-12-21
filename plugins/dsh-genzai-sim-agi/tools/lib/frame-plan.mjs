/**
 * @file frame-plan.mjs
 * @role B站「看视频」的时间规划：纯函数（参数解析 / 窗口 / 格子 / 时间点 / 转场吸附），零 IO。
 * @exports parseClock, parseWindow, parseGrid, parseWatchArgs, applyWatchDefaults, planTimes, snapTimes, formatTimes,
 *          DEFAULT_GRID, BURN_MODES, PICK_MODES
 * @note 为什么单独拆：旧 bili-watch.mjs 把参数、取帧、拼图、清理、记账揉在一个文件里，
 *       `--from 05:00` 这种"带值的旗标"会被旧写法误当成位置参数（grid/outDir）。
 *       这里只做纯计算，命令脚本只负责接线；`test-bili-frame-plan` 能离线钉死边界。
 */

export const DEFAULT_GRID = '3x3'
export const MIN_FRAME_GAP = 0.05

/** "90" / "1:30" / "01:02:03" → 秒；非法返回 null。 */
export function parseClock(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const parts = raw.split(':')
  if (parts.length > 3) return null
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null
  const nums = parts.map(Number)
  const sec = parts.length === 1
    ? nums[0]
    : parts.length === 2
      ? nums[0] * 60 + nums[1]
      : nums[0] * 3600 + nums[1] * 60 + nums[2]
  return Number.isFinite(sec) ? sec : null
}

/**
 * 解析抽取窗口。`from`/`to` 缺省 = 全片；越界夹紧；起点必须小于终点。
 * @returns {{start:number, end:number, error?:string}}
 */
export function parseWindow({ from, to } = {}, duration) {
  const dur = Math.max(0, Number(duration) || 0)
  const startRaw = from == null || from === '' ? 0 : parseClock(from)
  const endRaw = to == null || to === '' ? dur : parseClock(to)
  if (startRaw == null) return { start: 0, end: dur, error: `--from 不是合法时间：${from}` }
  if (endRaw == null) return { start: 0, end: dur, error: `--to 不是合法时间：${to}` }
  const start = Math.max(0, Math.min(startRaw, Math.max(0, dur - MIN_FRAME_GAP)))
  const end = Math.max(0, Math.min(endRaw, dur))
  if (!(end > start)) return { start, end, error: `窗口为空：${from ?? 0} → ${to ?? duration}（起点必须小于终点）` }
  return { start, end }
}

/** "3x3" → {cols:3, rows:3}；非法返回 null。 */
export function parseGrid(text) {
  const m = /^(\d{1,2})x(\d{1,2})$/i.exec(String(text ?? '').trim())
  if (!m) return null
  const cols = Number(m[1])
  const rows = Number(m[2])
  if (cols < 1 || rows < 1 || cols * rows > 36) return null
  return { cols, rows }
}

/** 分镜编号烧法（`--burn`）；非法值落回默认 index 并记进 unknown。 */
export const BURN_MODES = ['index', 'index+time', 'none']
/** 取帧策略（`--pick`）：默认段中点；sharp 取 3 候选比拉普拉斯方差（更慢）。 */
export const PICK_MODES = ['mid', 'sharp']

/**
 * 解析 watch-video 的参数。
 *
 * 兼容旧写法：`<BV> [3x3] [outDir] [--uniform] [--keep-mp4]`
 * 新增：`--from` / `--to`（带值）、`--max-mb`、`--grid`、`--substrip <每N秒>`。
 * P47-R5：**默认分镜**；`--uniform` 回旧等间隔九宫格；`--local` / `--list-local` 看本地视频；
 * `--no-subtitle` 明确"没有字幕"（不透传空文件时不要再回退抓 B站）。
 * 位置参数按出现顺序取：第 1 个 = BV，第 2 个若是格子格式就当格子，否则当 outDir；
 * 第 3 个 = outDir。这样 `watch-video BV 4x4 D:\dir` 和 `watch-video BV D:\dir` 都能用。
 */
export function parseWatchArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : []
  const valueFlags = new Set([
    'from', 'to', 'max-mb', 'grid', 'substrip',
    'burn', 'pick', 'budget', 'max-cells', 'subtitle-file', 'local', 'at', 'cell', 'asr-provider', 'kind',
    'language',
  ])
  const out = {
    bvid: '',
    grid: '',
    gridGiven: false,
    outDir: '',
    uniform: false,
    keepMp4: false,
    noHistory: false,
    from: '',
    to: '',
    maxMb: null,
    substrip: '',
    // P47-R5：默认分镜；`--uniform` 回旧路（两者都显式给时按 --uniform，冲突由命令脚本提示）。
    storyboard: true,
    storyboardGiven: false,
    burn: 'index',
    pick: 'mid',
    budget: null,
    maxCells: null,
    noStrip: false,
    subtitleFile: '',
    noSubtitle: false,
    audio: false,
    noScanCache: false,
    // P49-R2：扫描缓存（默认开；`--no-scan-cache` 强制重扫，给调参/排障用）
    // P49-R2：单帧放大（`--at mm:ss` / `--cell N`，1 起；命令层保证互斥）
    at: '',
    cell: null,
    hd: false,
    noProgress: false,
    // P53-R7：本地耳朵（默认不跑；显式 --asr 才跑，--no-asr 明确关）。
    asr: false,
    noAsr: false,
    asrProvider: '',
    // P54-R11：--language auto|zh|en|ja|ko|yue（不给则读 video.asr.language）。
    language: '',
    // P54-R9：watch 不重复抽音频打标；保留旗标只给明确提示（用 listen --speakers）。
    speakers: false,
    noSpeakers: false,
    // P53-R8：音频内容类型（speech 默认 / music 给 R9 用）。
    kind: 'speech',
    // P49-R4：调试开关——顺序取帧与逐点路径各渲一张，打完 SEQ-COMPARE 后保留顺序图（正常路径不受影响）
    compareSequential: false,
    // 本地视频（`<数据根>/videos/`）
    local: '',
    listLocal: false,
    positionals: [],
    unknown: [],
  }
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i]
    if (!arg.startsWith('--')) { out.positionals.push(arg); continue }
    const name = arg.slice(2)
    if (name === 'uniform') { out.uniform = true; continue }
    if (name === 'keep-mp4') { out.keepMp4 = true; continue }
    if (name === 'no-history') { out.noHistory = true; continue }
    if (name === 'storyboard') { out.storyboard = true; out.storyboardGiven = true; continue }
    if (name === 'no-strip') { out.noStrip = true; continue }
    if (name === 'no-subtitle') { out.noSubtitle = true; continue }
    if (name === 'audio') { out.audio = true; continue }
    if (name === 'list-local') { out.listLocal = true; continue }
    if (name === 'no-scan-cache') { out.noScanCache = true; continue }
    if (name === 'hd') { out.hd = true; continue }
    if (name === 'asr') { out.asr = true; continue }
    if (name === 'no-asr') { out.noAsr = true; continue }
    if (name === 'speakers') { out.speakers = true; continue }
    if (name === 'no-speakers') { out.noSpeakers = true; continue }
    if (name === 'no-progress') { out.noProgress = true; continue }
    if (name === 'compare-sequential') { out.compareSequential = true; continue }
    if (!valueFlags.has(name)) { out.unknown.push(name); continue }
    const next = list[i + 1]
    if (next === undefined || next.startsWith('--')) {
      // 裸旗标：--substrip 默认每 7 秒；其余带值旗标算用法错误（不猜）。
      if (name === 'substrip') out.substrip = '7'
      else out.unknown.push(name)
      continue
    }
    i += 1
    const key = name === 'max-mb'
      ? 'maxMb'
      : name === 'max-cells'
        ? 'maxCells'
        : name === 'subtitle-file'
          ? 'subtitleFile'
          : name === 'asr-provider'
            ? 'asrProvider'
            : name
    out[key] = next
    if (name === 'grid') out.gridGiven = true
  }
  const [first, second, third] = out.positionals
  out.bvid = first ?? ''
  if (second) {
    if (parseGrid(second)) { out.grid = second; out.gridGiven = true; out.outDir = third ?? '' }
    else out.outDir = second
  }
  if (!out.grid) out.grid = DEFAULT_GRID
  const maxMb = Number(out.maxMb)
  out.maxMb = Number.isFinite(maxMb) && maxMb > 0 ? maxMb : null
  const every = Number(out.substrip)
  out.substrip = Number.isFinite(every) && every > 0 ? String(every) : ''
  // 分镜参数逐项归一；给了非法值就记 unknown（调用方可提示，不静默改语义）。
  if (!BURN_MODES.includes(out.burn)) { out.unknown.push('burn'); out.burn = 'index' }
  if (!PICK_MODES.includes(out.pick)) { out.unknown.push('pick'); out.pick = 'mid' }
  const budget = Number(out.budget)
  out.budget = Number.isFinite(budget) && budget > 0 ? Math.round(budget) : null
  const maxCells = Number(out.maxCells)
  out.maxCells = Number.isFinite(maxCells) && maxCells > 0 ? Math.round(maxCells) : null
  out.subtitleFile = String(out.subtitleFile ?? '').trim()
  out.local = String(out.local ?? '').trim()
  out.asrProvider = String(out.asrProvider ?? '').trim().toLowerCase()
  out.language = String(out.language ?? '').trim().toLowerCase()
  out.kind = String(out.kind ?? '').trim().toLowerCase() || 'speech'
  if (!['speech', 'music'].includes(out.kind)) { out.unknown.push('kind'); out.kind = 'speech' }
  out.at = String(out.at ?? '').trim()
  const cellRaw = String(out.cell ?? '').trim()
  const cellNo = Number(cellRaw)
  out.cell = cellRaw !== '' && Number.isInteger(cellNo) && cellNo > 0 ? cellNo : null
  if (cellRaw !== '' && out.cell == null) out.unknown.push('cell')
  return out
}

/**
 * P49-R5：把 `watch.*` 配置并进命令行（读取顺序 flag > watch.* > 档位默认）。
 * 只做纯粹的合并/归一，不读文件；`null` 表示“交给档位默认”。
 * @param {{hd?:boolean, budget?:number|null, maxCells?:number|null}} args 已解析的命令行
 * @param {{hd?:boolean, budget?:number, maxCells?:number}} watch `config().watch`
 * @returns {{hd:boolean, budget:number|null, maxCells:number|null}}
 */
export function applyWatchDefaults(args = {}, watch = {}) {
  const pick = (flag, configured) => {
    const f = Number(flag)
    if (Number.isFinite(f) && f > 0) return Math.round(f)
    const w = Number(configured)
    return Number.isFinite(w) && w > 0 ? Math.round(w) : null
  }
  return {
    hd: args?.hd === true || watch?.hd === true,
    budget: pick(args?.budget, watch?.budget),
    maxCells: pick(args?.maxCells, watch?.maxCells),
  }
}

/**
 * 入口模式：默认 storyboard；`--uniform` 回旧等间隔九宫格（优先级高于 `--storyboard`）。
 * 纯函数，命令脚本直接消费；`notice` 给需要打印的提示（空串表示不用提示）。
 * `storyboardGiven` 只在用户**显式**给了 `--storyboard` 时才提示冲突；默认分镜 + --uniform 不吵。
 * @returns {{mode:'storyboard'|'uniform', notice:string}}
 */
export function resolveWatchMode({ storyboard = true, uniform = false, storyboardGiven = true } = {}) {
  if (uniform) {
    return {
      mode: 'uniform',
      notice: storyboard && storyboardGiven
        ? '（--uniform 与 --storyboard 同时给了：按 --uniform 走旧等间隔九宫格）'
        : '',
    }
  }
  return { mode: storyboard === false ? 'uniform' : 'storyboard', notice: '' }
}

/**
 * 在窗口里铺 count 个等间隔时间点（取每格中点）。
 * 视频极短时保底 1 帧 @ 0。
 */
export function planTimes({ duration, count, start = 0, end } = {}) {
  const dur = Math.max(0, Number(duration) || 0)
  const n = Math.max(1, Math.floor(Number(count) || 1))
  const a = Math.max(0, Number(start) || 0)
  const b = Math.max(a, Math.min(dur, end == null ? dur : Number(end)))
  if (!(b > a)) return [a]
  const span = b - a
  return Array.from({ length: n }, (_, i) => Math.min(b - MIN_FRAME_GAP, Math.max(a, a + ((i + 0.5) * span) / n)))
}

/**
 * 把等间隔骨架吸附到最近的转场点（只在 ±half 内吸），并保证严格递增。
 * 为什么先排序：转场点可能让两帧挨在一起，九宫格要按时间顺序读。
 */
export function snapTimes({ times = [], scenes = [], half = 0 } = {}) {
  const base = times.map(Number).filter((t) => Number.isFinite(t))
  if (!base.length) return { times: [], snapped: 0 }
  const sceneList = (Array.isArray(scenes) ? scenes : [])
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => a - b)
  if (!sceneList.length || !(half > 0)) return { times: base, snapped: 0 }
  let snapped = 0
  let prev = -Infinity
  const out = base.map((t) => {
    let best = t
    let bestDist = half
    for (const s of sceneList) {
      if (Math.abs(s - t) > half) continue
      const dist = Math.abs(s - t)
      if (dist <= bestDist) { best = s; bestDist = dist }
    }
    if (best !== t) snapped += 1
    // 保证严格递增：吸附后撞到前一帧就退 0.05 秒
    if (best <= prev + MIN_FRAME_GAP) best = prev + MIN_FRAME_GAP
    prev = best
    return Math.round(best * 100) / 100
  })
  return { times: out, snapped }
}

/** 时间点 → "1=00:01 2=00:05 …" */
export function formatTimes(times = []) {
  return times.map((t, i) => {
    const sec = Math.max(0, Number(t) || 0)
    const mm = String(Math.floor(sec / 60)).padStart(2, '0')
    const ss = String(Math.floor(sec % 60)).padStart(2, '0')
    return `${i + 1}=${mm}:${ss}`
  }).join('  ')
}
