#!/usr/bin/env node
/**
 * P52-F5：给已补 `｜BV…` 的旧 B站 观看短时补 `｜看点：…`（只动 text，保留 id/at/key）。
 *
 * 用法：
 *   node scripts/backfill-bili-short-content.mjs            # dry-run（默认）
 *   node scripts/backfill-bili-short-content.mjs --apply    # 备份后原子写
 *   node scripts/backfill-bili-short-content.mjs --character char-mw0l2w0q [--json]
 *
 * 规则：
 *   · 只处理 `key==='bili' && text.startsWith('在 B站 看了《') && text.includes('｜BV') && !text.includes('｜看点')`；
 *   · 看点优先读 `<data>/shots/subs/<BV>-*-lines.json`（取最新）里的 1–3 句字幕，去时间码/空白、≤120 字；
 *     没有字幕就按 `watch-history` 的 cellCount/cells 写“画面 N 格分镜”；都没有写“看完了”；
 *   · 不读图片、不写路径/令牌；不删行、不改 id/at/其它字段；
 *   · --apply 前备份 `<角色>/_work/memory-backup/<ISO>/short-term.jsonl`，现有角色写锁 + 原子 rename。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataPaths, resolveDataHome } from '../src/data-home.js'
import { withCharacterWriteLock } from '../src/memory-write-service.js'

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
const SUBS_DIR = path.join(data.home, 'shots', 'subs')

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function readWatchEntries(characterDir) {
  const file = path.join(characterDir, 'bili', 'watch-history.jsonl')
  const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
  const out = []
  for (const src of [rotated, file]) {
    if (!fs.existsSync(src)) continue
    for (const line of fs.readFileSync(src, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let entry = null
      try { entry = JSON.parse(line) } catch {}
      if (entry && entry.bvid) out.push(entry)
    }
  }
  return out
}

function linesFileFor(bv) {
  const exact = path.join(SUBS_DIR, `${bv}-lines.json`)
  if (fs.existsSync(exact)) return exact
  try {
    const files = fs.readdirSync(SUBS_DIR).filter((name) => name.startsWith(`${bv}-`) && name.endsWith('-lines.json'))
    if (!files.length) return ''
    files.sort()
    return path.join(SUBS_DIR, files[files.length - 1])
  } catch {
    return ''
  }
}

function cleanLine(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\[[^\]]{1,12}\]/g, '')
    .replace(/\d{1,2}:\d{2}(?:[.:]\d{1,2})?/g, '')
    .replace(/[（(][^）)]{1,12}[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 旧字幕缓存里经常是“好喵喵喵喵”“呀么呀么”这类识别噪声；宁可不写，也不把噪声当看点。 */
function isUsefulLook(text) {
  const s = String(text ?? '').trim()
  if (s.length < 6) return false
  const counts = new Map()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  const maxRepeat = Math.max(...counts.values())
  if (maxRepeat / s.length > 0.55) return false
  for (let len = 2; len <= 4; len += 1) {
    const seen = new Map()
    for (let i = 0; i + len <= s.length; i += 1) {
      const part = s.slice(i, i + len)
      seen.set(part, (seen.get(part) ?? 0) + 1)
    }
    if ([...seen.values()].some((n) => n >= 3)) return false
  }
  return /[\p{Script=Han}A-Za-z0-9]/u.test(s)
}

function lookFromLines(file, max = 120) {
  if (!file) return ''
  const raw = readJson(file, null)
  const list = Array.isArray(raw?.lines) ? raw.lines : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const text = cleanLine(item?.text)
    if (!isUsefulLook(text)) continue
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= 3) break
  }
  const joined = out.join(' / ').trim()
  return joined.length > max ? `${joined.slice(0, max)}…` : joined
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
if (!fs.existsSync(SHORT)) {
  console.error(`没有 short-term.jsonl：${SHORT}`)
  process.exit(2)
}

const watches = readWatchEntries(character.dir)
const watchByBv = new Map()
for (const item of watches) {
  const bv = String(item.bvid ?? '').trim()
  if (bv) watchByBv.set(bv, item)
}
const original = fs.readFileSync(SHORT, 'utf8')
const rows = original.split(/\r?\n/)
const report = {
  character: character.id,
  mode: APPLY ? 'apply' : 'dry-run',
  shortTerm: SHORT,
  scanned: rows.filter((line) => line.trim()).length,
  candidates: 0,
  withLines: 0,
  withCells: 0,
  filled: 0,
  already: 0,
  skipped: 0,
  applied: 0,
  samples: [],
  skipReasons: {},
}
const nextLines = []

for (const line of rows) {
  if (!line.trim()) continue
  let record = null
  try { record = JSON.parse(line) } catch { record = null }
  if (!record) { nextLines.push(line); continue }
  const text = String(record.text ?? '')
  if (record.key !== 'bili' || !text.startsWith('在 B站 看了《')) { nextLines.push(line); continue }
  if (text.includes('｜看点')) { report.already += 1; nextLines.push(line); continue }
  if (!text.includes('｜BV')) { report.skipped += 1; report.skipReasons.noBv = (report.skipReasons.noBv ?? 0) + 1; nextLines.push(line); continue }
  report.candidates += 1
  const bv = (text.match(/BV[0-9A-Za-z]{10}/) || [''])[0]
  const watch = watchByBv.get(bv) || null
  let look = lookFromLines(linesFileFor(bv))
  if (look) report.withLines += 1
  if (!look) {
    const cells = Number(watch?.cellCount ?? watch?.cells) || 0
    if (cells > 0) {
      look = `画面 ${cells} 格分镜`
      report.withCells += 1
    }
  }
  if (!look) {
    report.skipped += 1
    report.skipReasons.noContent = (report.skipReasons.noContent ?? 0) + 1
    nextLines.push(line)
    continue
  }
  const newText = `${text}｜看点：${look}`
  const newRecord = { ...record, text: newText }
  nextLines.push(JSON.stringify(newRecord))
  report.filled += 1
  if (report.samples.length < 12) report.samples.push({ id: record.id, at: record.at, bv, look, before: text.slice(0, 160), after: newText.slice(0, 220) })
}

const output = `${nextLines.join('\n')}\n`
report.changedBytes = Buffer.byteLength(output, 'utf8') - Buffer.byteLength(original, 'utf8')

if (APPLY && report.filled > 0) {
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
    report.applied = report.filled
    report.backup = result?.backupFile ?? path.join(backupDir, 'short-term.jsonl')
  } catch (error) {
    console.error(`写盘失败（未改动原文件）：${String(error?.message ?? error)}`)
    process.exit(1)
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`B站短时补看点（${report.mode}）· 角色 ${report.character}`)
  console.log(`  扫描 ${report.scanned} 行；候选 ${report.candidates}；字幕 ${report.withLines}；分镜格数 ${report.withCells}；可补 ${report.filled}；已是看点 ${report.already}；跳过 ${report.skipped}`)
  if (report.samples.length) {
    for (const item of report.samples) console.log(`    ${item.id} ${item.bv}\n      旧：${item.before}\n      新：${item.after}`)
  }
  if (APPLY) console.log(report.applied ? `  ✅ 已写入；备份：${report.backup}` : '  没有可改的行，未写盘')
  else console.log('  （dry-run）没有写盘。确认后加 --apply；应用前会备份到 <角色>/_work/memory-backup/<ISO>/。')
}
