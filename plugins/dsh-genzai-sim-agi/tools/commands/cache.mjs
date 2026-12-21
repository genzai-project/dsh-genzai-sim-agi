// 手动查看/清理 B站视频缓存（watch-video / debrief / subtitles 产出的 shots）。
// 日常命令会自动清理；这个入口给“现在就想知道占了多少 / 立刻清一次”用。
//
// P42-R2：缓存根改成 `<数据根>/shots`；旧位置 `~/.dsh/shots` 不自动搬、不静默删，
// 加 `--legacy` 才按同一套保留期一起清理（清完输出里会分开报两个根）。
// P49-R5：`--scan` 顺带清 `shots/scan-cache`（场景扫描缓存）；`--days N` 覆盖保留期；
// 默认也统计 scan-cache，并清 `data/videos/.trash`（同一保留期，默认 7 天）。
// P53-R4：默认操作新根 `<数据根>/video/{shots,videos}`（新根存在时）；`--legacy` 才连
// 迁移前的 `<数据根>/shots`、`<数据根>/videos` 与更老的 `~/.dsh/shots` 一起清。
import path from 'node:path'
import {
  formatShotsStats, pruneShots, shotsRoot, previousShotsRoot, legacyShotsRoot,
} from '../lib/shots-cache.mjs'
import {
  scanCacheRoot, scanCacheStats, pruneScanCache, DEFAULT_RETENTION_DAYS,
} from '../lib/scan-cache.mjs'
import {
  videosRoot, previousVideosRoot, videosTrashStats, pruneVideosTrash,
} from '../lib/local-video.mjs'
import { config } from '../lib/config.mjs'

const argv = process.argv.slice(2)
const legacy = argv.includes('--legacy')
const scan = argv.includes('--scan')
let days = null
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  const raw = arg === '--days' ? argv[i + 1] : (/^--days=/.test(arg) ? arg.slice(7) : null)
  if (raw == null) continue
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0) days = Math.round(n)
  if (arg === '--days') i += 1
}
const retention = days == null ? null : days
function configuredRetention() {
  if (retention != null) return retention
  try {
    const n = Number(config()?.shots?.retentionDays)
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETENTION_DAYS
  } catch {
    return DEFAULT_RETENTION_DAYS
  }
}
const keepDays = configuredRetention()

function human(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
  if (n >= 1024) return `${Math.round(n / 1024)}KB`
  return `${n}B`
}

const uniquePaths = (list) => {
  const out = []
  for (const item of list) {
    const dir = String(item ?? '').trim()
    if (!dir) continue
    if (out.some((seen) => path.resolve(seen) === path.resolve(dir))) continue
    out.push(dir)
  }
  return out
}

// ── shots（分镜/字幕/封面）──
const activeShots = shotsRoot()
const oldShots = previousShotsRoot()
const ancientShots = legacyShotsRoot()
const legacyShotRoots = legacy
  ? uniquePaths([oldShots, ancientShots]).filter((dir) => path.resolve(dir) !== path.resolve(activeShots))
  : []
const shotOptions = { root: activeShots, legacyRoots: legacyShotRoots }
if (retention != null) shotOptions.retentionDays = retention
const stats = pruneShots(shotOptions)
console.log(formatShotsStats(stats))
for (const root of stats.roots ?? []) console.log(`缓存根：${root}`)
if (legacy) {
  const l = stats.legacy ?? {}
  console.log(`旧缓存：${legacyShotRoots.join('、') || '(无)'}（剩 ${l.files ?? 0} 个 / 本次清 ${l.removed ?? 0} 个）`)
}

// ── 场景扫描缓存 ──
const activeScan = scanCacheRoot()
const oldScan = path.join(oldShots, 'scan-cache')
const scanRoots = legacy ? uniquePaths([activeScan, oldScan]) : [activeScan]
const sumScan = () => scanRoots.reduce((sum, root) => {
  const item = scanCacheStats({ root })
  return { files: sum.files + item.files, bytes: sum.bytes + item.bytes }
}, { files: 0, bytes: 0 })
const scanBefore = sumScan()
let scanPrune = { removed: 0, errors: [] }
if (scan) {
  for (const root of scanRoots) {
    const item = pruneScanCache({ root, retentionDays: keepDays })
    scanPrune.removed += item.removed ?? 0
    scanPrune.errors.push(...(item.errors ?? []))
  }
}
const scanAfter = sumScan()
const scanFreed = Math.max(0, scanBefore.bytes - scanAfter.bytes)
const scanRemoved = scan ? scanPrune.removed : 0
console.log(`扫描缓存：${scanAfter.files} 个 / ${human(scanAfter.bytes)}（保留 ${keepDays} 天${scan ? `，本次清 ${scanRemoved} 个 / ${human(scanFreed)}` : '，加 --scan 清理'}）`)
console.log(`扫描缓存根：${scanRoots.join('、')}`)

// ── 本地视频回收站（只清 .trash，不碰正式视频）──
const activeVideos = videosRoot()
const oldVideos = previousVideosRoot()
const trashRoots = legacy ? uniquePaths([activeVideos, oldVideos]) : [activeVideos]
let trash = { files: 0, bytes: 0, removed: 0, freed: 0, errors: [] }
for (const root of trashRoots) {
  const item = pruneVideosTrash({ root, retentionDays: keepDays })
  trash.files += item.files ?? 0
  trash.bytes += item.bytes ?? 0
  trash.removed += item.removed ?? 0
  trash.freed += item.freed ?? 0
  trash.errors.push(...(item.errors ?? []))
}
if (!legacy) {
  const all = videosTrashStats({})
  trash.files = all.files
  trash.bytes = all.bytes
}
console.log(`本地视频回收站：${trash.files} 个 / ${human(trash.bytes)}（保留 ${keepDays} 天，本次清 ${trash.removed} 个 / ${human(trash.freed)}）`)
console.log(`回收站根：${trashRoots.join('、')}`)

const errors = [
  ...(stats.errors ?? []),
  ...(scanPrune.errors ?? []),
  ...(trash.errors ?? []),
]
if (errors.length) {
  console.error(`有 ${errors.length} 个文件清理失败；第一个：${errors[0].file}（${errors[0].error}）`)
  process.exit(1)
}
