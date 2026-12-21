#!/usr/bin/env node
/**
 * P52-R7：给旧 B站 观看短时补 `｜BV…｜UP…`（只动这些行，保留 id/at/key）。
 *
 * 用法：
 *   node scripts/backfill-bili-short-bv.mjs                 # 只读预演（默认）；不写盘
 *   node scripts/backfill-bili-short-bv.mjs --apply         # 备份后原子写
 *   node scripts/backfill-bili-short-bv.mjs --character char-mw0l2w0q [--json]
 *
 * 规则：
 *   · 只处理 `key==='bili' && source==='system' && text.startsWith('在 B站 看了《') && !text.includes('｜BV')`；
 *   · 按标题 + 本地日（必要时 ±2 小时）匹配 `<角色>/bili/watch-history.jsonl`，时长/深浅看再收窄；
 *     同一标题同日出现多个不同 BV 又不收敛 → 记“冲突”，不动；
 *   · 只改 text，追加 `｜BV…｜UP …`；id/at/key/其它字段逐字保留（其余行原样写回）；
 *   · --apply 前备份 `<角色>/_work/memory-backup/<ISO>/short-term.jsonl`，用现有角色写锁 + 原子 rename；
 *   · 不处理评分/私信，不改标题缓存/轮次分组。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataPaths, resolveDataHome } from '../../src/data-home.js'
import { withCharacterWriteLock } from '../../src/memory-write-service.js'

const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const JSON_OUT = argv.includes('--json')
const argValue = (name, fallback = '') => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const requestedCharacter = String(argValue('--character', '')).trim()
const data = dataPaths(resolveDataHome())
const CHARS = data.characters

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function localDate(value) {
  const d = new Date(value)
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('sv-SE') : ''
}
function minutesOfText(text) {
  const m = String(text).match(/·\s*(\d+)\s*分钟/)
  return m ? Number(m[1]) : 0
}
function minutesOfWatch(entry) {
  const duration = Number(entry?.duration) || 0
  return duration > 0 ? Math.max(1, Math.round(duration / 60)) : 0
}
function titleOfText(text) {
  const src = String(text)
  const withUp = src.match(/^在 B站 看了《(.+)》（UP /)
  if (withUp) return withUp[1]
  const plain = src.match(/^在 B站 看了《(.+)》/)
  return plain ? plain[1] : ''
}
function deepMode(mode) {
  return ['full', 'frames', 'storyboard'].includes(String(mode))
}
function parseLines(text) {
  return String(text).split('\n').map((line, index) => ({ line, index })).filter((item) => item.line.trim())
}
function readWatchEntries(characterDir) {
  const file = path.join(characterDir, 'bili', 'watch-history.jsonl')
  const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
  const out = []
  for (const src of [rotated, file]) {
    if (!fs.existsSync(src)) continue
    for (const { line } of parseLines(fs.readFileSync(src, 'utf8'))) {
      const entry = (() => { try { return JSON.parse(line) } catch { return null } })()
      if (entry && (entry.bvid || entry.title)) out.push(entry)
    }
  }
  return out
}
function matchWatch(record, watches) {
  const title = titleOfText(record.text)
  if (!title) return { status: 'skip', reason: 'no-title' }
  const day = localDate(record.at)
  const minutes = minutesOfText(record.text)
  const deep = /·\s*深看/.test(record.text)
  const byTitle = watches.filter((item) => String(item.title ?? '').trim() === title)
  if (!byTitle.length) return { status: 'skip', reason: 'no-title-match' }
  let byDay = byTitle.filter((item) => localDate(item.at) === day)
  let byTime = false
  if (!byDay.length) {
    const at = Date.parse(record.at)
    byDay = byTitle.filter((item) => Number.isFinite(Date.parse(item.at)) && Math.abs(Date.parse(item.at) - at) <= 2 * 3600_000)
    byTime = byDay.length > 0
  }
  if (!byDay.length) return { status: 'skip', reason: 'no-date-match' }
  let pool = byDay
  if (minutes) {
    const fit = pool.filter((item) => minutesOfWatch(item) === minutes)
    if (fit.length) pool = fit
  }
  const modeFit = pool.filter((item) => deepMode(item.mode) === deep)
  if (modeFit.length) pool = modeFit
  const bvids = [...new Set(pool.map((item) => String(item.bvid ?? '').trim()).filter(Boolean))]
  if (!bvids.length) return { status: 'skip', reason: 'no-bvid' }
  if (bvids.length > 1) return { status: 'conflict', bvids, title }
  const hit = pool.find((item) => String(item.bvid ?? '').trim() === bvids[0])
  return { status: 'match', bvid: bvids[0], up: String(hit?.up ?? '').trim(), byTime, title }
}

const character = (() => {
  if (requestedCharacter) {
    const dir = path.join(CHARS, requestedCharacter)
    if (!fs.existsSync(path.join(dir, 'character.json'))) return { error: `找不到角色：${requestedCharacter}` }
    return { id: requestedCharacter, dir }
  }
  const current = readJson(path.join(CHARS, 'current.json'), null)
  const id = String(current?.id ?? '').trim()
  if (!id) return { error: '没有 current.json 指定的当前角色；用 --character <id> 指定' }
  const dir = path.join(CHARS, id)
  if (!fs.existsSync(path.join(dir, 'character.json'))) return { error: `当前角色目录不完整：${id}` }
  return { id, dir }
})()

if (character.error) {
  console.error(character.error)
  process.exit(2)
}

const SHORT = path.join(character.dir, 'memory-v2', 'short-term.jsonl')
const ROTATED = `${SHORT}.1`
if (!fs.existsSync(SHORT)) {
  console.error(`没有 short-term.jsonl：${SHORT}`)
  process.exit(2)
}

const watches = readWatchEntries(character.dir)
const original = fs.readFileSync(SHORT, 'utf8')
const rows = parseLines(original)
const report = {
  character: character.id,
  mode: APPLY ? 'apply' : 'dry-run',
  shortTerm: SHORT,
  watchEntries: watches.length,
  rotatedExists: fs.existsSync(ROTATED),
  scanned: rows.length,
  already: 0,
  candidates: 0,
  matched: 0,
  applied: 0,
  byTime: 0,
  skipped: 0,
  conflicts: 0,
  skipReasons: {},
  skipSamples: [],
  conflictTitles: [],
  samples: [],
}

const nextLines = []
for (const row of rows) {
  const record = (() => { try { return JSON.parse(row.line) } catch { return null } })()
  nextLines.push(row.line)
  if (!record) continue
  const text = String(record.text ?? '')
  if (record.key !== 'bili' || record.source !== 'system' || !text.startsWith('在 B站 看了《')) continue
  if (text.includes('｜BV')) { report.already += 1; continue }
  report.candidates += 1
  const hit = matchWatch(record, watches)
  if (hit.status === 'skip') {
    report.skipped += 1
    report.skipReasons[hit.reason] = (report.skipReasons[hit.reason] ?? 0) + 1
    if (report.skipSamples.length < 10) report.skipSamples.push({ id: record.id, at: record.at, title: hit.title, reason: hit.reason, text: text.slice(0, 120) })
    continue
  }
  if (hit.status === 'conflict') {
    report.conflicts += 1
    report.conflictTitles.push({ id: record.id, at: record.at, title: hit.title, bvids: hit.bvids })
    continue
  }
  const up = String(hit.up || '未知').slice(0, 40)
  const suffix = `｜${hit.bvid}｜UP ${up}`
  const newText = `${text}${suffix}`
  const newRecord = { ...record, text: newText }
  nextLines[nextLines.length - 1] = JSON.stringify(newRecord)
  report.matched += 1
  if (hit.byTime) report.byTime += 1
  if (report.samples.length < 8) {
    report.samples.push({ id: record.id, at: record.at, before: text, after: newText })
  }
}

const output = `${nextLines.join('\n')}\n`
report.changedBytes = Buffer.byteLength(output, 'utf8') - Buffer.byteLength(original, 'utf8')

if (APPLY && report.matched > 0) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = path.join(character.dir, '_work', 'memory-backup', stamp)
  try {
    const result = withCharacterWriteLock(character.dir, () => {
      fs.mkdirSync(backupDir, { recursive: true })
      const backupFile = path.join(backupDir, 'short-term.jsonl')
      fs.copyFileSync(SHORT, backupFile)
      const tmp = `${SHORT}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, output, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmp, SHORT)
      return { backupFile }
    })
    if (result && typeof result === 'object' && result.ok === false) {
      console.error(`写盘失败：${result.error ?? result.code ?? 'unknown'}`)
      process.exit(1)
    }
    report.applied = report.matched
    report.backup = result?.backupFile ?? path.join(backupDir, 'short-term.jsonl')
  } catch (error) {
    console.error(`写盘失败（未改动原文件）：${String(error?.message ?? error)}`)
    process.exit(1)
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`B站短时补 BV/UP（${report.mode}）· 角色 ${report.character}`)
  console.log(`  扫描 ${report.scanned} 行 / watch-history ${report.watchEntries} 条`)
  console.log(`  已是新格式 ${report.already}；候选 ${report.candidates}；可补 ${report.matched}（按时间兜底 ${report.byTime}）；跳过 ${report.skipped}；冲突 ${report.conflicts}`)
  if (Object.keys(report.skipReasons).length) console.log(`  跳过原因：${JSON.stringify(report.skipReasons)}`)
  if (report.skipSamples.length) {
    console.log('  跳过样例（找不到同名 watch-history）：')
    for (const item of report.skipSamples) console.log(`    · ${item.at} ${item.id} ${item.text}`)
  }
  if (report.conflictTitles.length) {
    console.log('  冲突（同一个标题/日期匹配到多个 BV，未改动）：')
    for (const item of report.conflictTitles.slice(0, 10)) {
      console.log(`    · ${item.at} ${item.title} → ${item.bvids.join(' / ')}`)
    }
  }
  if (report.rotatedExists) console.log('  注意：存在 short-term.jsonl.1（轮转文件），本脚本只处理当前文件')
  if (report.samples.length) {
    console.log('  样例：')
    for (const item of report.samples) {
      console.log(`    ${item.id} ${item.at}`)
      console.log(`      旧：${item.before.slice(0, 160)}`)
      console.log(`      新：${item.after.slice(0, 180)}`)
    }
  }
  if (APPLY) {
    console.log(report.applied ? `  ✅ 已写入；备份：${report.backup}` : '  没有可补的行，未写盘')
  } else {
    console.log('  （dry-run）没有写盘。确认后加 --apply；应用前会备份到 <角色>/_work/memory-backup/<ISO>/。')
  }
}
