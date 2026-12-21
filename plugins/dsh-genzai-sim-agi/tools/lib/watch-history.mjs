/**
 * B站「看过什么」的观看历史（按角色隔离）。
 *
 * 为什么需要单独一份：
 *   原来的 `bili-memory.json` 是从评分/评论/日记反推出来的“记忆”，
 *   只保留有互动的视频；排在前面的 5 条初筛（debrief --no-frames）根本没记。
 *   设置页要回答的是“她今天到底看了什么”，所以这里在真正读视频时直接追加。
 *
 * 写入：`debrief`（浅看/深看都记）与直接调用的 `watch-video`。
 * P53-R4：新根优先（`<角色>/video/watch-history*.jsonl`），没有/未迁移时回退旧
 * `<角色>/bili/watch-history*.jsonl`；迁移器把旧文件复制到新根后写新根。
 * 格式：一行一个 JSON，append-only；同一条视频 30 分钟内同模式只记一次。
 */
import fs from 'node:fs'
import path from 'node:path'
import { biliState, videoStateDir } from './state-paths.mjs'
import { recordBiliWatchMemory } from './memory-record.mjs'

function legacyMode() {
  return String(process.env.GENZAI_VIDEO_LEGACY ?? '').trim() === '1'
}

/** 迁移前旧位置（角色 `bili/watch-history.jsonl`）。 */
export function legacyWatchHistoryFile() {
  return biliState('watch-history.jsonl')
}

/** P53-R4 新位置（角色 `video/watch-history.jsonl`）。 */
export function newWatchHistoryFile() {
  return path.join(videoStateDir(), 'watch-history.jsonl')
}

/**
 * 当前观看历史文件：`GENZAI_VIDEO_LEGACY=1` → 旧；新目录已存在（迁移后）→ 新；否则旧。
 * 迁移前一直写旧根，避免“新文件把旧 76 条历史遮住”。
 */
export function watchHistoryFile() {
  if (legacyMode()) return legacyWatchHistoryFile()
  const fresh = newWatchHistoryFile()
  try {
    if (fs.statSync(path.dirname(fresh)).isDirectory()) return fresh
  } catch {}
  return legacyWatchHistoryFile()
}

export const WATCH_HISTORY_FILE = () => watchHistoryFile()
export const WATCH_HISTORY_ROTATED = () => watchHistoryFile().replace(/\.jsonl$/, '.1.jsonl')
const MAX_BYTES = 2 * 1024 * 1024
const DEDUPE_MS = 30 * 60 * 1000

const localDate = (value) => {
  const t = new Date(value)
  return Number.isFinite(t.getTime()) ? t.toLocaleDateString('sv-SE') : ''
}
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0))
const short = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

function readTail(file, maxBytes = MAX_BYTES) {
  try {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/** 只保留展示需要的字段；未知字段不落盘（避免把内部状态写进历史）。 */
export function normalizeWatchEntry(entry = {}) {
  const rawAt = String(entry.at ?? '').trim()
  const dateText = String(entry.date ?? '').trim()
  let at = ''
  let dateOnly = entry.dateOnly === true
  if (rawAt) {
    const t = new Date(rawAt)
    if (Number.isFinite(t.getTime())) at = t.toISOString()
  }
  if (!at && dateText) {
    const t = new Date(`${dateText}T12:00:00+08:00`)
    if (Number.isFinite(t.getTime())) { at = t.toISOString(); dateOnly = true }
  }
  const unknownDate = entry.unknownDate === true
  if (!at) at = unknownDate ? '1970-01-01T00:00:00.000Z' : new Date().toISOString()
  // P47-R5：分镜元数据。`cells` 允许是数量或紧凑数组；旧记录没有这些字段就保持 0/false。
  const cells = Array.isArray(entry.cells)
    ? entry.cells.slice(0, 200).map((cell, index) => ({
      index: Math.max(1, Math.round(Number(cell?.index ?? cell?.i ?? index + 1))),
      from: Math.max(0, Number(cell?.from) || 0),
      to: Math.max(0, Number(cell?.to) || 0),
      frameAt: Number.isFinite(Number(cell?.frameAt)) ? Number(cell.frameAt) : null,
      cutCount: Math.max(0, Math.round(Number(cell?.cutCount) || 0)),
    }))
    : Math.max(0, Math.min(1000, Math.round(Number(entry.cells) || 0)))
  const cellCountRaw = Number(entry.cellCount)
  const cellCount = Math.max(0, Math.min(1000, Math.round(Number.isFinite(cellCountRaw)
    ? cellCountRaw
    : Array.isArray(cells) ? cells.length : cells)))
  // P49-R2：单帧放大（mode=zoom）。`at` 是记录时间，不能再占；zoom 自己的时间/格号收进嵌套对象。
  const zoomRaw = entry.zoom && typeof entry.zoom === 'object' && !Array.isArray(entry.zoom) ? entry.zoom : null
  let zoom = null
  if (zoomRaw) {
    const from = Math.max(0, Number(zoomRaw.from) || 0)
    const toRaw = Number(zoomRaw.to)
    zoom = {
      at: short(zoomRaw.at, 12),
      cell: Math.max(0, Math.min(10000, Math.round(Number(zoomRaw.cell) || 0))),
      from,
      to: Number.isFinite(toRaw) && toRaw > from ? toRaw : from,
    }
  }
  return {
    at,
    unknownDate,
    dateOnly: dateOnly && !unknownDate,
    bvid: /^BV[0-9A-Za-z]{10}$/.test(String(entry.bvid ?? '')) ? String(entry.bvid) : '',
    aid: String(entry.aid ?? ''),
    title: short(entry.title, 180),
    up: short(entry.up, 80),
    upMid: short(entry.upMid, 20),
    duration: clamp(entry.duration, 0, 24 * 3600),
    tname: short(entry.tname, 40),
    mode: ['meta', 'full', 'frames', 'memory', 'storyboard', 'zoom'].includes(entry.mode) ? entry.mode : 'meta',
    frames: entry.frames === true,
    source: short(entry.source ?? 'debrief', 24),
    sheet: short(entry.sheet, 400),
    subs: short(entry.subs, 400),
    score: entry.score == null || entry.score === '' || !Number.isFinite(Number(entry.score)) ? null : Number(entry.score),
    // P47 分镜：旧记录缺字段按 0/false（UI 仍按旧读法显示）。
    cells,
    cellCount,
    imageBytes: Math.max(0, Math.min(1024 * 1024 * 1024, Math.round(Number(entry.imageBytes) || 0))),
    hasLines: entry.hasLines === true,
    local: entry.local === true,
    tokenEstimate: Math.max(0, Math.min(1000000, Math.round(Number(entry.tokenEstimate) || 0))),
    board: short(entry.board, 400),
    // P49-R3：清单路径（R6 抽屉要读）；旧记录没有就是空串。aborted=285s 安全网文字回退。
    index: short(entry.index, 400),
    aborted: entry.aborted === true,
    ...(zoom ? { zoom } : {}),
  }
}

/** 追加一条观看记录；失败不抛（不能因为历史文件坏了就让看视频本身失败）。 */
export function appendWatch(entry = {}, { file = WATCH_HISTORY_FILE() } = {}) {
  try {
    const item = normalizeWatchEntry(entry)
    if (!item.bvid && !item.title) return { ok: false, reason: '缺少 bvid/title' }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 去重：同一条视频、同一种读法、30 分钟内只记一次。
    const recent = readTail(file, 64 * 1024)
      .split('\n')
      .filter(Boolean)
      .slice(-80)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
    const last = recent.findLast?.((x) => x.bvid === item.bvid) ?? [...recent].reverse().find((x) => x.bvid === item.bvid)
    const itemTime = new Date(item.at).getTime()
    if (last && last.mode === item.mode && itemTime - new Date(last.at).getTime() < DEDUPE_MS) {
      return { ok: false, reason: 'duplicate', file }
    }
    // 简单轮转：超过 2MB 就把当前文件改名成 .1，再从空文件开始追加。
    try {
      if (fs.statSync(file).size > MAX_BYTES) {
        const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
        fs.renameSync(file, rotated)
      }
    } catch {}
    fs.appendFileSync(file, `${JSON.stringify(item)}\n`)
    // P25：每看一次视频就往当前角短时记忆记一笔；失败不影响观看历史。
    // P52-R7：显式把 bvid/up/duration/tname/cellCount 传过去（不改观看历史的记录形状）。
    try {
      recordBiliWatchMemory({
        bvid: item.bvid,
        title: item.title,
        up: item.up,
        duration: item.duration,
        tname: item.tname,
        cellCount: item.cellCount,
        mode: item.mode,
        local: item.local,
        at: item.at,
      })
    } catch {}
    return { ok: true, item, file }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

function parseLines(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch {}
  }
  return out
}

function scoreMap(scoresFile) {
  const all = readJson(scoresFile, {}) ?? {}
  const map = new Map()
  for (const [day, list] of Object.entries(all)) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item?.bv) continue
      map.set(`${day}|${item.bv}`, { score: Number(item.score) || 0, reason: String(item.reason ?? '').slice(0, 120) })
    }
  }
  return map
}

function memoryEntries(memoryFile) {
  const data = readJson(memoryFile, null)
  const entries = Array.isArray(data?.entries) ? data.entries : []
  return entries
    .filter((e) => e && (e.type === 'video' || e.bvid) && e.bvid)
    .map((e) => {
      // ⚠️ 2026-10-23 修：`at: ""` 是空字符串，`??` 不会回落到 date，
      //    new Date('') 无效 → 旧写法回落到 Date.now()，于是**每条无 at 的旧记忆
      //    每次刷新都变成“刚刚看过”**（原神/鸣潮那两条就属于这种）。这里按 date 回填；
      //    连 date 都没有的标 1970 + unknownDate，页面显示「日期未知」，不再冒充今天。
      const rawAt = String(e.at ?? '').trim()
      const dateText = String(e.date ?? '').trim()
      let at = ''
      let dateOnly = false
      if (rawAt) {
        const t = new Date(rawAt)
        if (Number.isFinite(t.getTime())) at = t.toISOString()
      }
      if (!at && dateText) {
        const t = new Date(`${dateText}T12:00:00+08:00`)
        if (Number.isFinite(t.getTime())) { at = t.toISOString(); dateOnly = true }
      }
      const unknownDate = !at
      if (!at) at = '1970-01-01T00:00:00.000Z'
      return {
        at,
        unknownDate,
        dateOnly,
        bvid: String(e.bvid ?? ''),
        title: short(e.title, 180),
        up: '',
        duration: 0,
        mode: 'memory',
        source: 'memory',
        // bili-memory 里没评分的条目 score 默认是 0；没有 reason 的 0 分不要当成“0/20”。
        score: (Number.isFinite(Number(e.score)) && (Number(e.score) > 0 || e.reason))
          ? Number(e.score) : null,
        reason: short(e.reason, 120),
        backfilled: true,
      }
    })
}

/**
 * 读取观看历史（新记录 + 从旧记忆补的历史），按时间倒序。
 * @param {{file?:string, memoryFile?:string, scoresFile?:string, limit?:number, q?:string, days?:number, now?:number}} opts
 */
export function readWatchHistory({
  file = WATCH_HISTORY_FILE(),
  memoryFile = biliState('bili-memory.json'),
  scoresFile = biliState('scores.json'),
  limit = 200,
  q = '',
  days = 0,
  now = Date.now(),
} = {}) {
  const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
  const raw = [...parseLines(readTail(rotated)), ...parseLines(readTail(file))]
  const entries = raw
    .map((x) => normalizeWatchEntry(x))
    .filter((x) => x.bvid || x.title)
    .sort((a, b) => new Date(a.at) - new Date(b.at))

  // 展示去重：同一条视频 30 分钟内的“浅看→深看”只留一行，并保留更深的读法/截图。
  // 隔天重看（>30 分钟）仍会保留两条，历史里能看出“又刷了一遍”。
  const rank = { memory: 0, meta: 1, full: 2, frames: 3, storyboard: 4, zoom: 5 }
  const compact = []
  for (const item of entries) {
    const prev = compact[compact.length - 1]
    if (prev && prev.bvid === item.bvid
      && new Date(item.at) - new Date(prev.at) < DEDUPE_MS) {
      const deeper = (rank[item.mode] ?? 0) >= (rank[prev.mode] ?? 0)
      const merged = {
        ...prev,
        ...(deeper ? item : {}),
        at: deeper ? item.at : prev.at,
        mode: deeper ? item.mode : prev.mode,
        unknownDate: prev.unknownDate === true || item.unknownDate === true,
        dateOnly: prev.dateOnly === true || item.dateOnly === true,
        frames: prev.frames || item.frames,
        sheet: (deeper ? item.sheet : prev.sheet) || prev.sheet || item.sheet,
        subs: (deeper ? item.subs : prev.subs) || prev.subs || item.subs,
        score: item.score ?? prev.score,
        // P47 分镜元数据：深读那一侧优先，但空值不覆盖已有值。
        board: (deeper ? item.board : prev.board) || prev.board || item.board || '',
        index: (deeper ? item.index : prev.index) || prev.index || item.index || '',
        aborted: prev.aborted === true || item.aborted === true,
        cells: (deeper && item.cellCount) ? item.cells : (prev.cells ?? item.cells ?? 0),
        cellCount: Math.max(Number(prev.cellCount) || 0, Number(item.cellCount) || 0),
        imageBytes: Math.max(Number(prev.imageBytes) || 0, Number(item.imageBytes) || 0),
        hasLines: prev.hasLines === true || item.hasLines === true,
        local: (deeper ? item.local : prev.local) === true,
        tokenEstimate: Number((deeper ? item.tokenEstimate : prev.tokenEstimate) || 0) || Number(prev.tokenEstimate) || Number(item.tokenEstimate) || 0,
      }
      compact[compact.length - 1] = merged
    } else {
      compact.push(item)
    }
  }

  const seenBv = new Set(compact.map((x) => x.bvid).filter(Boolean))
  for (const item of memoryEntries(memoryFile)) {
    if (seenBv.has(item.bvid)) continue
    seenBv.add(item.bvid)
    compact.push(item)
  }

  const scores = scoreMap(scoresFile)
  for (const item of compact) {
    const hit = scores.get(`${localDate(item.at)}|${item.bvid}`)
    if (!hit) continue
    if (item.score == null) item.score = hit.score
    if (!item.reason) item.reason = hit.reason
  }

  const cutoff = Number(days) > 0 ? now - Number(days) * 86400000 : 0
  const query = String(q ?? '').trim().toLowerCase()
  const all = compact
    .filter((x) => !cutoff || new Date(x.at).getTime() >= cutoff)
    .filter((x) => !query || `${x.title} ${x.up} ${x.bvid}`.toLowerCase().includes(query))
    .sort((a, b) => new Date(b.at) - new Date(a.at))

  const today = localDate(now)
  const weekAgo = now - 7 * 86400000
  return {
    file,
    memoryFile,
    items: all.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200))),
    total: all.length,
    stats: {
      today: all.filter((x) => localDate(x.at) === today).length,
      last7d: all.filter((x) => new Date(x.at).getTime() >= weekAgo).length,
      deep: all.filter((x) => x.mode === 'full' || x.mode === 'frames' || x.mode === 'storyboard' || x.mode === 'zoom').length,
      storyboard: all.filter((x) => x.mode === 'storyboard').length,
      zoom: all.filter((x) => x.mode === 'zoom').length,
      backfilled: all.filter((x) => x.backfilled).length,
      uniqueVideos: new Set(all.map((x) => x.bvid || x.title).filter(Boolean)).size,
    },
    generatedAt: new Date().toISOString(),
  }
}
