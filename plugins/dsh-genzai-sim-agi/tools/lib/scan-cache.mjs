/**
 * @file scan-cache.mjs
 * @role P49-R2：场景扫描结果缓存（一条片一个窗口一个 key，7 天，可随时清）。
 * @exports SCANNER_VERSION, SCAN_CACHE_DIRNAME, DEFAULT_RETENTION_DAYS, MAX_ENTRIES, MAX_FILE_BYTES,
 *          scanCacheRoot, sourceIdFor, fileSourceId, scanCacheKey,
 *          readScanCache, writeScanCache, pruneScanCache, scanCacheStats
 * @note 零第三方依赖。缓存只存「切点/分数」这类可重算的派生数据，损坏/版本不符一律当 miss，不抛错。
 *       key 里带 sourceId（B站 cid / 本地 realpath+mtime+size），片源换了自然失效；算法改了要 +SCANNER_VERSION。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { shotsRoot } from './shots-cache.mjs'
import { config } from './config.mjs'

/** 扫描算法版本：cuts/scores 的语义变了就 +1（旧缓存自动 miss）。 */
export const SCANNER_VERSION = 1
export const SCAN_CACHE_DIRNAME = 'scan-cache'
export const DEFAULT_RETENTION_DAYS = 7
/** 超过这个数量按最旧淘汰，避免缓存目录无限长。 */
export const MAX_ENTRIES = 2000
/** 单个缓存文件上限：超过就不写（宁可不缓存，也不裁分数改变规划结果）。 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024

const DAY_MS = 24 * 60 * 60 * 1000

function defaultRetentionDays() {
  try {
    const value = Number(config()?.shots?.retentionDays)
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RETENTION_DAYS
  } catch {
    return DEFAULT_RETENTION_DAYS
  }
}

/** 缓存目录：`<shots 根>/scan-cache`（与 video/subs/covers 同级）。 */
export function scanCacheRoot(root = shotsRoot()) {
  return path.join(String(root || shotsRoot()), SCAN_CACHE_DIRNAME)
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex')
}

/**
 * 本地视频的 sourceId：realpath + mtimeMs + size。文件被覆盖/改名/搬走都会变。
 * @param {string} file
 * @returns {string} 失败返回空串（调用方按"没有 sourceId"处理，不缓存）
 */
export function fileSourceId(file) {
  const target = String(file ?? '').trim()
  if (!target) return ''
  try {
    const real = fs.realpathSync(target)
    const stat = fs.statSync(real)
    return `file:${real}:${Math.floor(stat.mtimeMs)}:${stat.size}`
  } catch {
    return ''
  }
}

/**
 * B站 / 本地统一 sourceId。
 * - B站：`bv:<BV>:cid:<cid>`（没有 cid 返回空——绝不用 cid=0 当键）
 * - 本地：`file:<realpath>:<mtimeMs>:<size>`
 */
export function sourceIdFor({ bvid = '', cid = null, file = '' } = {}) {
  if (file) return fileSourceId(file)
  const bv = String(bvid ?? '').trim()
  const cidNo = Number(cid)
  if (!bv || !Number.isFinite(cidNo) || cidNo <= 0) return ''
  return `bv:${bv}:cid:${Math.round(cidNo)}`
}

/**
 * key = sha1(sourceId|from|to|mode|threshold|scannerVersion)。
 * from/to 固定 3 位小数（窗口秒数），threshold 记请求值（`auto` 或数字）。
 */
export function scanCacheKey({
  sourceId = '', from = 0, to = 0, mode = 'storyboard', threshold = 'auto',
  scannerVersion = SCANNER_VERSION,
} = {}) {
  const id = String(sourceId ?? '').trim()
  if (!id) return ''
  const f = Number(from)
  const t = Number(to)
  if (!Number.isFinite(f) || !Number.isFinite(t)) return ''
  const payload = [id, f.toFixed(3), t.toFixed(3), String(mode || 'storyboard'), String(threshold ?? 'auto'), Number(scannerVersion) || SCANNER_VERSION].join('|')
  return sha1(payload)
}

function cacheFile(key, root) {
  return path.join(root, `${key}.json`)
}

/**
 * 读缓存。任何异常（缺失/损坏/版本不符/key 不符/过期）都返回 `{hit:false, reason}`，绝不抛。
 * @returns {{hit:true, entry:object, file:string}|{hit:false, reason:string, file:string}}
 */
export function readScanCache(key, {
  root = scanCacheRoot(),
  now = Date.now(),
  retentionDays = defaultRetentionDays(),
} = {}) {
  const id = String(key ?? '').trim()
  if (!id) return { hit: false, reason: 'no-key', file: '' }
  const file = cacheFile(id, root)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { hit: false, reason: 'missing', file }
  }
  let entry
  try {
    entry = JSON.parse(raw)
  } catch {
    return { hit: false, reason: 'corrupt', file }
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { hit: false, reason: 'corrupt', file }
  if (Number(entry.version) !== 1) return { hit: false, reason: 'version', file }
  if (Number(entry.scannerVersion) !== SCANNER_VERSION) return { hit: false, reason: 'version', file }
  if (String(entry.key ?? '') !== id) return { hit: false, reason: 'key', file }
  if (!String(entry.sourceId ?? '').trim()) return { hit: false, reason: 'corrupt', file }
  if (!Array.isArray(entry.cuts)) return { hit: false, reason: 'corrupt', file }
  if (entry.scores != null && !Array.isArray(entry.scores)) return { hit: false, reason: 'corrupt', file }
  const created = Date.parse(String(entry.createdAt ?? ''))
  if (!Number.isFinite(created)) return { hit: false, reason: 'corrupt', file }
  const retention = Number(retentionDays)
  if (Number.isFinite(retention) && retention > 0 && Number(now) - created > retention * DAY_MS) {
    try { fs.rmSync(file, { force: true }) } catch {}
    return { hit: false, reason: 'expired', file }
  }
  return { hit: true, entry, file }
}

function listCacheFiles(root) {
  const out = []
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const item of entries) {
    if (!item.isFile() || !item.name.endsWith('.json')) continue
    const full = path.join(root, item.name)
    try {
      const stat = fs.statSync(full)
      out.push({ full, name: item.name, size: stat.size, mtime: stat.mtimeMs })
    } catch {}
  }
  return out
}

/**
 * 超量淘汰：先删过期（按 createdAt；解析不了就按 mtime），仍然超过 `maxEntries` 时按 mtime 最旧删到
 * `targetEntries`（默认 90%，2000 → 1800）。单个删除失败只记 errors。
 */
export function pruneScanCache({
  root = scanCacheRoot(),
  now = Date.now(),
  retentionDays = defaultRetentionDays(),
  maxEntries = MAX_ENTRIES,
  targetEntries = 0,
} = {}) {
  const files = listCacheFiles(root)
  const removed = []
  const errors = []
  const retention = Number(retentionDays)
  const cutoff = Number.isFinite(retention) && retention > 0 ? Number(now) - retention * DAY_MS : 0
  const alive = []
  for (const file of files) {
    let created = NaN
    try {
      const entry = JSON.parse(fs.readFileSync(file.full, 'utf8'))
      created = Date.parse(String(entry?.createdAt ?? ''))
    } catch {}
    const isOld = cutoff > 0 && Number.isFinite(created) && created < cutoff
    if (!isOld) { alive.push(file); continue }
    try { fs.rmSync(file.full, { force: true }); removed.push(file) } catch (error) { errors.push({ file: file.full, error: String(error?.message ?? error) }) }
  }
  const cap = Math.max(1, Math.floor(Number(maxEntries) || MAX_ENTRIES))
  let target = Math.floor(Number(targetEntries) || 0)
  if (!(target > 0)) target = Math.max(1, Math.min(cap, Math.floor(cap * 0.9)))
  if (alive.length > cap) {
    alive.sort((a, b) => (a.mtime - b.mtime) || a.name.localeCompare(b.name))
    const drop = alive.length - target
    for (const file of alive.slice(0, Math.max(0, drop))) {
      try { fs.rmSync(file.full, { force: true }); removed.push(file) } catch (error) { errors.push({ file: file.full, error: String(error?.message ?? error) }) }
    }
  }
  return { root, removed: removed.length, kept: Math.max(0, files.length - removed.length), errors }
}

/**
 * 写缓存：先写临时文件再 rename（Windows 先删目标）。写失败只返回 `{ok:false}`，不影响主流程。
 * @returns {{ok:boolean, file?:string, bytes?:number, code?:string, error?:string}}
 */
export function writeScanCache(entry, {
  root = scanCacheRoot(),
  now = Date.now(),
  maxEntries = MAX_ENTRIES,
} = {}) {
  const key = String(entry?.key ?? '').trim()
  if (!key || !/^[0-9a-f]{40}$/.test(key)) return { ok: false, code: 'BAD_KEY', error: '缓存 key 不是 sha1' }
  const payload = {
    ...entry,
    version: 1,
    scannerVersion: SCANNER_VERSION,
    key,
    createdAt: entry?.createdAt ?? new Date(Number(now) || Date.now()).toISOString(),
  }
  let text
  try {
    text = `${JSON.stringify(payload)}\n`
  } catch (error) {
    return { ok: false, code: 'SERIALIZE', error: String(error?.message ?? error) }
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_FILE_BYTES) return { ok: false, code: 'TOO_LARGE', error: `${bytes} > ${MAX_FILE_BYTES}` }
  const target = cacheFile(key, root)
  const tmp = path.join(root, `.${key}.${process.pid}.${Date.now()}.tmp`)
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(tmp, text, 'utf8')
    try { fs.rmSync(target, { force: true }) } catch {}
    fs.renameSync(tmp, target)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    return { ok: false, code: 'WRITE', error: String(error?.message ?? error) }
  }
  try { pruneScanCache({ root, now, maxEntries }) } catch {}
  return { ok: true, file: target, bytes }
}

/** 缓存占用（给 `cache` 命令 / 设置卡用）。 */
export function scanCacheStats({ root = scanCacheRoot() } = {}) {
  const files = listCacheFiles(root)
  return { root, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) }
}
