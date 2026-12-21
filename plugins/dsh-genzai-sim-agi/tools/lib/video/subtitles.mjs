/**
 * @file video/subtitles.mjs
 * @role 通用字幕解析/对齐/清单/硬字幕粗判（B站 WBI 部分不在这里，见 tools/lib/subtitle-source.mjs）。
 * @exports MAX_INDEX_CHARS, parseSrt, parseAss, parseVtt, parseTaggedText, parseSubtitleJson,
 *          parseSubtitleContent, loadSubtitleFile, loadSidecar, truncateAtSentence, alignLinesToCells,
 *          formatIndex, dedupeSubtitleLines, pickStripLines, stripTimesFromLines, clockText,
 *          hardSubScore, likelyHardSubs
 * @note 从 subtitle-source.mjs 拆出：视频核心（tools/lib/video/*）不得 import B站 API，
 *       但抽帧管线仍要清单/对齐；B站 取字幕只留在 adapters/bili.mjs。
 */
import fs from 'node:fs'
import path from 'node:path'

/** MCP 文本预算（P49-R3 从 6000 放宽到 8000）；清单单独封顶留点余量给其它行。 */
export const MAX_INDEX_CHARS = 8000

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)))
/* ───────────────────────────── 本地字幕解析（纯函数） ───────────────────────────── */

/** `00:00:01,000` / `00:00:01.000` → 秒；坏值 NaN。 */
export function parseTimestamp(text) {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(text ?? '').trim())
  if (!m) return NaN
  const h = Number(m[1] ?? 0)
  const min = Number(m[2])
  const sec = Number(m[3])
  const frac = m[4] ? Number(`0.${m[4].padEnd(3, '0')}`) : 0
  return h * 3600 + min * 60 + sec + frac
}

function cleanSubText(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\\N|\\n/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** SRT → `{from,to,text}`（容忍缺序号、CRLF、两句一行、HTML 标签）。 */
export function parseSrt(text) {
  const out = []
  const blocks = String(text ?? '').replace(/\r\n?/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const rows = block.split('\n').map((r) => r.trim()).filter(Boolean)
    if (!rows.length) continue
    let cursor = 0
    if (/^\d+$/.test(rows[0])) cursor = 1
    const m = /^(\S+)\s*-->\s*(\S+)/.exec(rows[cursor] ?? '')
    if (!m) continue
    const from = parseTimestamp(m[1])
    const to = parseTimestamp(m[2])
    const body = cleanSubText(rows.slice(cursor + 1).join(' '))
    if (!Number.isFinite(from) || !Number.isFinite(to) || !body) continue
    out.push({ from, to: Math.max(from, to), text: body })
  }
  return out.sort((a, b) => a.from - b.from)
}

const ASS_DEFAULT_FIELDS = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text']

/** ASS/SSA → `{from,to,text}`（只读 `[Events]`；`Format:` 决定字段顺序）。 */
export function parseAss(text) {
  const out = []
  let inEvents = false
  let fields = null
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^\[.*\]$/.test(line)) { inEvents = /^\[events\]$/i.test(line); fields = null; continue }
    if (!inEvents) continue
    if (/^format\s*:/i.test(line)) {
      fields = line.slice(line.indexOf(':') + 1).split(',').map((s) => s.trim().toLowerCase())
      continue
    }
    if (!/^dialogue\s*:/i.test(line)) continue
    const cols = fields ?? ASS_DEFAULT_FIELDS
    const rest = line.slice(line.indexOf(':') + 1)
    // 前 n-1 个字段按逗号切；最后一个字段（text）允许含逗号。
    const parts = []
    let start = 0
    for (let i = 0; i < cols.length - 1; i += 1) {
      const idx = rest.indexOf(',', start)
      if (idx < 0) break
      parts.push(rest.slice(start, idx))
      start = idx + 1
    }
    parts.push(rest.slice(start))
    if (parts.length < cols.length) continue
    const at = (name) => parts[cols.indexOf(name)] ?? ''
    const from = parseTimestamp(at('start'))
    const to = parseTimestamp(at('end'))
    const body = cleanSubText(at('text'))
    if (!Number.isFinite(from) || !Number.isFinite(to) || !body) continue
    out.push({ from, to: Math.max(from, to), text: body })
  }
  return out.sort((a, b) => a.from - b.from)
}

/** WebVTT → `{from,to,text}`（跳过 WEBVTT 头/`NOTE`/`STYLE` 块）。 */
export function parseVtt(text) {
  const out = []
  const blocks = String(text ?? '').replace(/\r\n?/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const rows = block.split('\n').map((r) => r.trim()).filter(Boolean)
    if (!rows.length) continue
    if (/^WEBVTT/i.test(rows[0]) || /^NOTE\b/i.test(rows[0]) || /^STYLE\b/i.test(rows[0])) continue
    let cursor = 0
    if (!rows[0].includes('-->') && rows.length > 1) cursor = 1
    const m = /^(\S+)\s*-->\s*(\S+)/.exec(rows[cursor] ?? '')
    if (!m) continue
    const from = parseTimestamp(m[1])
    const to = parseTimestamp(m[2])
    const body = cleanSubText(rows.slice(cursor + 1).join(' '))
    if (!Number.isFinite(from) || !Number.isFinite(to) || !body) continue
    out.push({ from, to: Math.max(from, to), text: body })
  }
  return out.sort((a, b) => a.from - b.from)
}

/**
 * debrief 写出的 `[mm:ss] 台词` 纯文本（也接受 `[hh:mm:ss]`）。
 * 每句的 `to` 取下一句起点（最后一句 +3 秒），与旧 `subAt` 的兜底一致。
 */
export function parseTaggedText(text) {
  const rows = []
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]\s*(.+)$/.exec(raw.trim())
    if (!m) continue
    const from = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3])
    const body = cleanSubText(m[4])
    if (!body) continue
    rows.push({ from, text: body })
  }
  const out = rows.sort((a, b) => a.from - b.from).map((row, i) => ({
    from: row.from,
    to: rows[i + 1]?.from ?? row.from + 3,
    text: row.text,
  }))
  return out
}

/**
 * `--subtitle-file` 的 JSON：数组、`{lines}`、`{body}`（B站 原样）、`{subtitles}`、`{data:{body}}` 都认。
 * 字段名容忍 `text|content|line`、`from|start|startTime|t`、`to|end|endTime`。
 */
export function parseSubtitleJson(input) {
  let data = input
  if (typeof input === 'string') {
    try { data = JSON.parse(input) } catch { return [] }
  }
  let list = null
  if (Array.isArray(data)) list = data
  else if (Array.isArray(data?.lines)) list = data.lines
  else if (Array.isArray(data?.body)) list = data.body
  else if (Array.isArray(data?.subtitles)) list = data.subtitles
  else if (Array.isArray(data?.data?.body)) list = data.data.body
  if (!list) return []
  const out = []
  for (const item of list) {
    const text = String(item?.text ?? item?.content ?? item?.line ?? '').replace(/\s+/g, ' ').trim()
    const from = Number(item?.from ?? item?.start ?? item?.startTime ?? item?.t)
    const toRaw = Number(item?.to ?? item?.end ?? item?.endTime)
    if (!Number.isFinite(from) || !text) continue
    const to = Number.isFinite(toRaw) && toRaw > from ? toRaw : from + 3
    out.push({ from: Math.max(0, from), to, text })
  }
  return out.sort((a, b) => a.from - b.from)
}

/**
 * 按内容自动判格式解析。
 * @returns {{lines:Array, format:'srt'|'ass'|'vtt'|'json'|'tagged'|'empty'}}
 */
export function parseSubtitleContent(text, { hint = '' } = {}) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  const trimmed = raw.trim()
  const ext = String(hint ?? '').toLowerCase().replace(/^\./, '')
  if (!trimmed) return { lines: [], format: 'empty' }
  if (ext === 'json' || /^[[{]/.test(trimmed)) {
    const json = parseSubtitleJson(trimmed)
    if (json.length) return { lines: json, format: 'json' }
    if (ext === 'json') return { lines: [], format: 'empty' }
  }
  if (ext === 'ass' || ext === 'ssa' || /^\[script info\]/i.test(trimmed) || /\[events\]/i.test(trimmed)) {
    const ass = parseAss(trimmed)
    if (ass.length) return { lines: ass, format: 'ass' }
  }
  if (ext === 'vtt' || /^WEBVTT/i.test(trimmed) || (/-->/.test(trimmed) && /\d\.\d{3}\s*-->/.test(trimmed))) {
    const vtt = parseVtt(trimmed)
    if (vtt.length) return { lines: vtt, format: 'vtt' }
  }
  if (/-->/.test(trimmed)) {
    const srt = parseSrt(trimmed)
    if (srt.length) return { lines: srt, format: 'srt' }
  }
  const tagged = parseTaggedText(trimmed)
  if (tagged.length) return { lines: tagged, format: 'tagged' }
  return { lines: [], format: 'empty' }
}

/**
 * 读 `--subtitle-file`：JSON / `.srt` / `.ass` / `.vtt` / debrief 的 txt；失败给原因。
 *
 * P47-R5：显式空 JSON（如 `{"lines":[]}` / `{"body":[]}`）返回 `ok:true, empty:true`，
 * 让上层能区分"没传字幕文件"和"上层明确说这条视频没字幕"——后者不要再回退去抓 B站。
 */
export function loadSubtitleFile(file) {
  const target = String(file ?? '').trim()
  if (!target) return { ok: false, lines: [], source: '', error: '--subtitle-file 是空的' }
  let text
  try {
    text = fs.readFileSync(target, 'utf8')
  } catch (error) {
    return { ok: false, lines: [], source: '', error: `读不了字幕文件：${error?.code ?? error}` }
  }
  const hint = path.extname(target)
  let meta = null
  if (String(hint).toLowerCase() === '.json') {
    try {
      const data = JSON.parse(text.replace(/^\uFEFF/, ''))
      if (data && typeof data === 'object' && !Array.isArray(data)) meta = data
    } catch {}
  }
  const metaSource = String(meta?.source ?? '').trim().slice(0, 40)
  const parsed = parseSubtitleContent(text, { hint })
  if (!parsed.lines.length) {
    const explicitEmpty = Array.isArray(meta?.lines) && meta.lines.length === 0
      || Array.isArray(meta?.body) && meta.body.length === 0
      || Array.isArray(meta?.subtitles) && meta.subtitles.length === 0
    if (explicitEmpty) {
      return {
        ok: true, lines: [], source: metaSource ? `file-json:${metaSource}` : 'file-json', format: 'json', empty: true, metaSource,
      }
    }
    return { ok: false, lines: [], source: '', error: `字幕文件里没解析出句子（${hint || '未知格式'}）` }
  }
  return {
    ok: true,
    lines: parsed.lines,
    source: metaSource ? `file-${parsed.format}:${metaSource}` : `file-${parsed.format}`,
    format: parsed.format,
    metaSource,
  }
}

/** 同目录同名 sidecar：`.srt` → `.ass` → `.vtt`（只读，不递归）。 */
export function loadSidecar(videoFile) {
  const file = String(videoFile ?? '').trim()
  if (!file) return { ok: false, lines: [], source: '', error: '没有视频路径' }
  const base = file.replace(/\.[^./\\]+$/, '')
  for (const ext of ['srt', 'ass', 'vtt']) {
    const candidate = `${base}.${ext}`
    try {
      if (!fs.statSync(candidate).isFile()) continue
    } catch { continue }
    const loaded = loadSubtitleFile(candidate)
    if (loaded.ok) return { ...loaded, source: `sidecar-${ext}`, path: candidate }
  }
  return { ok: false, lines: [], source: '', error: '没有同名 .srt/.ass/.vtt' }
}

/* ───────────────────────────── 对齐与文字清单 ───────────────────────────── */

const SENTENCE_END = /[。！？；…!?;]|\.(?=\s|$)/g

/**
 * 在句末截断（不硬切半句）。`limit` 含结尾的 `…`。
 * 找不到句末标点才退回硬切（总比丢整段好）。
 */
export function truncateAtSentence(text, limit) {
  const src = String(text ?? '')
  const cap = Math.floor(Number(limit) || 0)
  if (!(cap > 0) || src.length <= cap) return src
  const room = Math.max(1, cap - 1)
  const head = src.slice(0, room)
  let best = -1
  SENTENCE_END.lastIndex = 0
  let m
  while ((m = SENTENCE_END.exec(head)) !== null) {
    if (m.index + 1 >= Math.floor(room * 0.5)) best = m.index + 1
  }
  if (best > 0) return `${src.slice(0, best)}…`
  return `${head.trimEnd()}…`
}

/** 秒 → `mm:ss`（时长/字幕时间用；超过 1 小时给 `h:mm:ss`）。 */
export function clockText(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`
}

/** 秒 → `mm:ss.cc`（清单里的格时间，0.01 秒精度）。 */
export function timecode(sec) {
  const totalCs = Math.max(0, Math.round((Number(sec) || 0) * 100))
  const m = Math.floor(totalCs / 6000)
  const s = Math.floor((totalCs % 6000) / 100)
  const cs = totalCs % 100
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

/** `[mm:ss]`（一句台词前的标记）。 */
function sentenceMark(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(total / 60)
  const s = String(total % 60).padStart(2, '0')
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`
}

function uniqueLines(list) {
  const out = []
  for (const line of list) {
    const text = String(line?.text ?? '').trim()
    if (!text) continue
    const last = out[out.length - 1]
    if (last && last.text === text) { last.repeat = (last.repeat ?? 1) + 1; continue }
    out.push({ from: Number(line.from) || 0, to: Number(line.to) || Number(line.from) || 0, text })
  }
  return out
}

/**
 * 字幕行去重（R7，SUBS 取样用）：连续且**时间段相邻**的同文本行合成一条，
 * 保留首句 `from`、末句 `to`、重复次数。间隔很远的同名台词不合并（那是真的说了两遍）。
 */
export function dedupeSubtitleLines(lines) {
  const out = []
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = String(line?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const from = Math.max(0, Number(line?.from) || 0)
    const toRaw = Number(line?.to)
    const to = Number.isFinite(toRaw) && toRaw > from ? toRaw : from
    const last = out[out.length - 1]
    if (last && last.text === text && from <= last.to + 0.5) {
      last.to = Math.max(last.to, to)
      last.repeat = (last.repeat ?? 1) + 1
      continue
    }
    out.push({ from, to, text, repeat: 1 })
  }
  return out
}

/**
 * 字幕条按行取样：去重后最多 `maxRows` 行；超了按时间等距抽（保留首尾）。
 * 这比按格 frameAt 抽更干净——长格里的台词不会被漏掉，短格/重复句也不会连出同一句三遍。
 * @param {Array<{from:number,to:number,text:string}>} lines
 * @param {{maxRows?:number}} [opts]
 */
export function pickStripLines(lines, { maxRows = 24 } = {}) {
  const list = dedupeSubtitleLines(lines)
  const cap = Math.max(1, Math.round(Number(maxRows) || 24))
  if (list.length <= cap) return list
  if (cap === 1) return [list[Math.floor((list.length - 1) / 2)]]
  return Array.from({ length: cap }, (_, i) => list[Math.round((i * (list.length - 1)) / (cap - 1))])
}

/**
 * 字幕条取点：每行**时间中点** + `offset`（窗口起点，秒），升序。
 * 没有字幕行时返回 `[]`，调用方再退回按格中点/硬字幕。
 * @returns {number[]} 绝对时间（秒）
 */
export function stripTimesFromLines(lines, { offset = 0, maxRows = 24 } = {}) {
  const shift = Number(offset) || 0
  return pickStripLines(lines, { maxRows })
    .map((line) => Number((((line.from + line.to) / 2) + shift).toFixed(3)))
    .filter((t) => Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b)
}

/**
 * 按时间重叠把台词贴到格上：跨格的句子两边都保留（宁可重复，不让某格没话说）。
 * 每格文本封顶 `maxCharsPerCell`，截断落句末。
 * P49-R3：`markCarryOver` 时，在本格开始前就开说的句子前加「（接上格）」（只加在第二格）。
 *
 * @param {Array<{from:number,to:number}>} cells
 * @param {Array<{from:number,to:number,text:string}>} lines
 * @param {{maxCharsPerCell?:number, markCarryOver?:boolean}} [opts]
 * @returns {Array} 新格列表（带 `lines` / `text` / `chars` / `totalLines` / `carry`）
 */
export function alignLinesToCells(cells, lines, { maxCharsPerCell = 120, markCarryOver = false } = {}) {
  const cap = Math.max(1, Math.round(Number(maxCharsPerCell) || 120))
  const pool = (Array.isArray(lines) ? lines : [])
    .map((line) => {
      const from = Math.max(0, Number(line?.from) || 0)
      const toRaw = Number(line?.to)
      const text = String(line?.text ?? '').replace(/\s+/g, ' ').trim()
      return { from, to: Number.isFinite(toRaw) && toRaw > from ? toRaw : from + 0.1, text }
    })
    .filter((line) => line.text)
    .sort((a, b) => a.from - b.from)
  return (Array.isArray(cells) ? cells : []).map((cell) => {
    const from = Number(cell.from) || 0
    const to = Number(cell.to) || from
    const hit = pool.filter((line) => line.to > from + 1e-6 && line.from < to - 1e-6)
    const uniq = uniqueLines(hit)
    const carry = uniq.map((line) => Boolean(markCarryOver) && Number(line.from) < from - 1e-6)
    const joined = uniq.map((line, i) => `${carry[i] ? '（接上格）' : ''}${line.text}`).join(' ')
    const text = truncateAtSentence(joined, cap)
    return {
      ...cell, lines: uniq, text, chars: text.length, totalLines: uniq.length, carry,
    }
  })
}

/** 一格里的台词：两句以上逐句标 `[mm:ss]`（多句时模型才能对上时间）；截断时给「共 N 句，+M 句」。 */
function speechOf(cell, cap, offset = 0) {
  const lines = Array.isArray(cell.lines) ? cell.lines : []
  const carry = Array.isArray(cell.carry) ? cell.carry : []
  const text = String(cell.text ?? '')
  if (lines.length < 2) {
    // P49-R3-fix1：单句格不能用 cell.text（它已经带过一次「（接上格）」），否则会出双前缀。
    const body = lines.length ? String(lines[0].text ?? '') : ''
    const prefix = carry[0] ? '（接上格）' : ''
    return `${prefix}${truncateAtSentence(body, cap)}`
  }
  const parts = []
  let used = 0
  let dropped = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const prefix = carry[i] ? '（接上格）' : ''
    const mark = `${prefix}[${sentenceMark(Number(line.from) + offset)}]${line.text}`
    if (parts.length > 0 && used + mark.length + 1 > cap) { dropped += 1; continue }
    parts.push(mark)
    used += mark.length + 1
  }
  if (parts.length < 2) return text
  const suffix = dropped > 0 ? ` …（共 ${lines.length} 句，+${dropped} 句）` : ''
  return `${parts.join(' ')}${suffix}`
}

/**
 * 生成 `index.txt` 文本（P47-PLAN §3.5）。
 *
 * `offset` 用于 `--from/--to` 窗口：格与台词在内部是窗口相对时间，写清单时补回绝对时间，
 * 这样"第 5 格 03:29"能直接对到原片；`windowLabel` 只在头行注明窗口范围。
 *
 * @param {{input:string, duration:number, width:number, height:number, cells:Array,
 *          lines?:Array, source?:string, tokens?:number, maxChars?:number, maxCellChars?:number,
 *          offset?:number, windowLabel?:string}} opts
 * @returns {string}
 */
export function formatIndex({
  input = '', duration = 0, width = 0, height = 0, cells = [], lines = [],
  source = '', tokens = 0, maxChars = MAX_INDEX_CHARS, maxCellChars = 240,
  offset = 0, windowLabel = '',
} = {}) {
  const list = Array.isArray(cells) ? cells : []
  const cap = Math.max(200, Math.round(Number(maxChars) || MAX_INDEX_CHARS))
  const cellCap = Math.max(20, Math.round(Number(maxCellChars) || 240))
  const shift = Number(offset) || 0
  const lane = source ? ` · 字幕 ${source} ${lines.length} 句` : ' · 无字幕'
  const window = windowLabel ? ` · 窗口 ${windowLabel}` : ''
  const header = [
    '# 分镜清单',
    `输入: ${String(input || '视频')}${window} · 时长 ${clockText(duration)} · 画布 ${Math.round(width)}x${Math.round(height)} · ${list.length} 格 · 估算 ${Math.round(Number(tokens) || 0)} token${lane}`,
  ]
  const body = []
  let used = header.join('\n').length + 1
  let cut = false
  for (const cell of list) {
    const index = Math.max(1, Math.round(Number(cell.index ?? cell.i ?? (body.length + 1))))
    const row = Math.max(1, Math.round(Number(cell.row) || 1))
    const col = Math.max(1, Math.round(Number(cell.col) || 1))
    const speech = speechOf(cell, cellCap, shift)
    const frameAt = Number(cell.frameAt ?? (Number(cell.from) + Number(cell.to)) / 2) + shift
    const line = `cell ${index} (r${row}c${col}, image 1) = ${timecode(Number(cell.from) + shift)}–${timecode(Number(cell.to) + shift)}, `
      + `frame@${timecode(frameAt)}, cuts ${Math.max(0, Number(cell.cutCount) || 0)}`
      + `${speech ? `; "${speech.replace(/"/g, '”')}"` : ''}`
    if (used + line.length + 1 > cap) { cut = true; break }
    body.push(line)
    used += line.length + 1
  }
  if (cut) body.push(`…（已截断，共 ${list.length} 格；用 --from/--to 分段看余下）`)
  return [...header, ...body].join('\n')
}

/* ───────────────────────────── 硬字幕粗判 ───────────────────────────── */

/**
 * 画面底部字幕带里"像文字的亮点"占比（0–1）。
 *
 * 没有 OCR，只做一个很便宜的判别：近白色 + 左右 2px 内有深色邻居（文字边缘的局部高对比）。
 * 用途只是决定"要不要多出一张字幕条给眼睛看"，判错不影响分镜本身。
 *
 * @param {Buffer} buffer rawvideo rgb24（任意小尺寸，如 320×180）
 * @param {{band?:[number,number]}} opts
 */
export function hardSubScore(buffer, width, height, { band = [0.82, 0.98] } = {}) {
  const W = Math.max(1, Math.round(Number(width) || 0))
  const H = Math.max(1, Math.round(Number(height) || 0))
  if (!Buffer.isBuffer(buffer) || buffer.length < W * H * 3) return 0
  const y0 = clampInt(Math.floor(H * Math.min(band[0], band[1])), 0, H - 1)
  const y1 = clampInt(Math.ceil(H * Math.max(band[0], band[1])), y0 + 1, H)
  const luma = (x, y) => {
    const i = (y * W + x) * 3
    return 0.299 * buffer[i] + 0.587 * buffer[i + 1] + 0.114 * buffer[i + 2]
  }
  const isWhite = (x, y) => {
    const i = (y * W + x) * 3
    const r = buffer[i]
    const g = buffer[i + 1]
    const b = buffer[i + 2]
    return 0.299 * r + 0.587 * g + 0.114 * b >= 232 && Math.max(r, g, b) - Math.min(r, g, b) <= 40
  }
  const hasDarkNear = (x, y) => {
    for (let d = 1; d <= 2; d += 1) {
      if (x - d >= 0 && luma(x - d, y) < 70) return true
      if (x + d < W && luma(x + d, y) < 70) return true
    }
    return false
  }
  let hit = 0
  let total = 0
  for (let y = y0; y < y1; y += 1) {
    for (let x = 0; x < W; x += 1) {
      total += 1
      if (isWhite(x, y) && hasDarkNear(x, y)) hit += 1
    }
  }
  return total > 0 ? hit / total : 0
}

/**
 * 多帧分数 → 是否像有硬字幕：中位数达到阈值，或至少一半样本达标且有明显尖峰。
 * 阈值保守（宁可漏判，不硬塞一张空字幕条）。
 */
export function likelyHardSubs(scores, { threshold = 0.004 } = {}) {
  const list = (Array.isArray(scores) ? scores : []).map(Number).filter(Number.isFinite)
  if (!list.length) return false
  const sorted = [...list].sort((a, b) => a - b)
  const median = sorted[Math.floor((sorted.length - 1) / 2)]
  const hits = list.filter((v) => v >= threshold).length
  return median >= threshold || (hits >= Math.ceil(list.length / 2) && sorted[sorted.length - 1] >= threshold * 2)
}
