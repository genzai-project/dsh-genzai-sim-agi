/**
 * @file tools/lib/memory-record.mjs
 * @role B站观看/评分 → 短时记忆（key=bili）
 * @exports recordBiliWatchMemory, recordBiliScoreMemory, recordBiliActionMemory, recordBiliMusicNote,
 *          formatBiliWatchText, formatBiliActionText, formatBiliMusicNote, biliWatchPoint, cleanBiliPointLine
 * @depends ./state-paths.mjs, ./shots-cache.mjs, ../../../../src/memory-write-service.js
 * @note 看视频/记分失败不能反过来影响 B站动作；没有当前角色/写锁超时都静默。
 *       同一视频同一天只记一次；30 分钟内的观看+评分会自然聚成同一轮。
 *       P52-R7：观看记录补 BV/UP/分类/看点（看点只读 shots/subs 的文本缓存，绝不读分镜图片、不写路径/令牌）；
 *       观看/评分是她做的事 → isSelf:true、speaker 她。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { currentCharacter, CHARACTERS_DIR } from './state-paths.mjs'
import { shotsPath } from './shots-cache.mjs'
import { appendShortMemory } from '../../../../src/memory-write-service.js'
import { config } from './config.mjs'

const POINT_MAX_CHARS = 120

function localDate(value) {
  const d = new Date(value || Date.now())
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('sv-SE') : new Date().toLocaleDateString('sv-SE')
}

function short(value, max = 180) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function redactOwner(text) {
  try {
    const owner = String(config()?.owner?.name ?? '').trim()
    if (owner.length >= 2) return String(text).split(owner).join('主人')
  } catch {}
  return String(text)
}

/** 看点：去时间码/格号/路径/控制字符，只留一句人话（≤120 字）。 */
export function cleanBiliPointLine(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[A-Za-z]:\\[^\s，。；、）)】]+/g, ' ')
    .replace(/(?:^|\s)\/(?:[^\s/]+\/)+[^\s]*/g, ' ')
    .replace(/\[\s*\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*\]/g, ' ')
    .replace(/[（(]?\s*\d{1,2}:\d{2}(?::\d{2})?\s*[）)]?/g, ' ')
    .replace(/第\s*\d+\s*格|格\s*\d+|cell\s*\d+|#\s*\d+/gi, ' ')
    .replace(/[<>{}[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function trimPoint(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  return text.length > POINT_MAX_CHARS ? `${text.slice(0, POINT_MAX_CHARS - 1)}…` : text
}

/** 最新的一份 `<BV>-lines.json`（debrief 的 `<BV>-lines.json` 优先，其次带时间戳的缓存）；只看文本。 */
function readSubLines(bvid) {
  try {
    const dir = shotsPath('subs')
    const names = fs.readdirSync(dir)
      .filter((name) => name === `${bvid}-lines.json` || (name.startsWith(`${bvid}-`) && name.endsWith('-lines.json')))
    if (!names.length) return []
    let file = path.join(dir, `${bvid}-lines.json`)
    if (!names.includes(`${bvid}-lines.json`)) {
      let newest = -1
      for (const name of names) {
        const full = path.join(dir, name)
        try {
          const stat = fs.statSync(full)
          if (stat.mtimeMs > newest) { newest = stat.mtimeMs; file = full }
        } catch {}
      }
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(raw?.lines) ? raw.lines : []
  } catch {
    return []
  }
}

/** 看点优先级：调用方显式传入 → 字幕文本缓存 → debrief 文本首段 → 画面 N 格分镜。 */
export function biliWatchPoint(entry = {}) {
  const given = trimPoint(cleanBiliPointLine(entry.point || entry.note || ''))
  if (given) return given
  const bvid = String(entry.bvid ?? '').trim()
  if (bvid) {
    const picked = []
    for (const line of readSubLines(bvid)) {
      const text = cleanBiliPointLine(line?.text ?? '')
      if (!text || text.length < 4) continue
      picked.push(text)
      if (picked.length >= 3) break
    }
    if (picked.length) return trimPoint(picked.join(' / '))
    try {
      const debrief = fs.readFileSync(path.join(shotsPath('subs'), `${bvid}-debrief.txt`), 'utf8')
      const para = String(debrief).replace(/\r\n?/g, '\n').split(/\n{2,}/)
        .map((item) => cleanBiliPointLine(item))
        .find((item) => item.length >= 4)
      if (para) return trimPoint(para)
    } catch {}
  }
  const cells = Math.max(0, Math.round(Number(entry.cellCount) || 0))
  return cells > 0 ? `画面 ${cells} 格分镜` : '画面分镜未取到'
}

function characterDir() {
  const cur = currentCharacter()
  return cur?.id ? path.join(CHARACTERS_DIR, cur.id) : ''
}

function write(text, idempotencyKey, { at = '', extra = {} } = {}) {
  const dir = characterDir()
  if (!dir || !text) return { ok: false, skipped: 'no-character' }
  try {
    return appendShortMemory(dir, {
      key: 'bili', kind: 'bili', source: 'self',
      speaker: '她', isSelf: true,
      at: at || new Date().toISOString(),
      text: redactOwner(text),
      ...extra,
    }, { source: 'bili', idempotencyKey })
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function validBvid(value) {
  return /^BV[0-9A-Za-z]{10}$/.test(String(value ?? '').trim())
}

/**
 * 纯格式化：在 B站 看了《标题》（UP xx）· N 分钟 · 深看｜BV…｜分类：…｜看点：…（≤300 字）
 * 抽出来给迁移/证据脚本只读复用，避免为了看样例去写记忆。
 */
export function formatBiliWatchText(entry = {}) {
  const bvid = validBvid(entry.bvid) ? String(entry.bvid).trim() : ''
  const title = short(entry.title || bvid || '一条视频', 120)
  if (!title) return ''
  const up = short(entry.up, 40)
  const duration = Number(entry.duration) || 0
  const minutes = duration > 0 ? `${Math.max(1, Math.round(duration / 60))} 分钟` : ''
  const mode = ['full', 'frames', 'storyboard'].includes(entry.mode) ? '深看' : '浅看'
  const tname = short(entry.tname, 24) || '未分类'
  const base = `在 B站 看了《${title}》${up ? `（UP ${up}）` : ''}${minutes ? `· ${minutes} ` : ''}· ${mode}${entry.local === true ? ' · 本地视频' : ''}${bvid ? `｜${bvid}` : ''}｜分类：${tname}`
  let text = base
  const point = biliWatchPoint({ ...entry, bvid })
  // 先留标题/UP/分类，再按剩余额度放看点；总长硬上限 300。
  const room = 300 - base.length - '｜看点：'.length
  if (point && room >= 8) text = `${base}｜看点：${trimPoint(point).slice(0, Math.min(POINT_MAX_CHARS, room))}`
  if (text.length > 300) text = text.slice(0, 300)
  return text
}

export function recordBiliWatchMemory(entry = {}) {
  const text = formatBiliWatchText(entry)
  if (!text) return { ok: false, skipped: 'empty' }
  const bvid = validBvid(entry.bvid) ? String(entry.bvid).trim() : ''
  const title = short(entry.title || bvid || '一条视频', 120)
  return write(text, `bili-watch:${bvid || title}:${localDate(entry.at)}`, { at: entry.at })
}

// ── P52-R8：评论/回复/动态/分享（“她做的事”）进短时 ─────────────────────────
const BILI_ACTION_TYPES = new Set(['comment', 'reply', 'dynamic', 'share'])

/** 动作正文脱敏：去掉本机路径、把 token/密钥样式打码（记忆里不写这些）。 */
function redactActionText(value) {
  return String(value ?? '')
    .replace(/[A-Za-z]:\\[^\s，。；、）)】]+/g, ' ')
    .replace(/(?:^|\s)\/(?:[^\s/]+\/)+[^\s]*/g, ' ')
    .replace(/https?:\/\/[^\s)】]+/g, (url) => {
      try {
        const parsed = new URL(url)
        return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '')
      } catch { return '（链接已省略）' }
    })
    .replace(/\b(Bearer|token|secret|password|令牌|密钥)\s*[=:：]\s*[^\s，。；、）)】]+/gi, '$1=***')
    .replace(/\b[0-9a-f]{32,64}\b/gi, '***')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 评论《X》：… / 回复《X》：… / 发动态：… / 分享视频《X》：…（≤300 字） */
export function formatBiliActionText({ type = 'comment', targetTitle = '', text = '' } = {}) {
  const kind = BILI_ACTION_TYPES.has(type) ? type : 'comment'
  const title = short(targetTitle, 60) || '一条视频'
  const body = short(redactActionText(text), 260)
  if (!body) return ''
  let out = kind === 'dynamic' ? `发动态：${body}`
    : kind === 'share' ? `分享视频《${title}》：${body}`
      : kind === 'reply' ? `回复《${title}》：${body}`
        : `评论《${title}》：${body}`
  if (out.length > 300) out = `${out.slice(0, 299)}…`
  return out
}

/**
 * B站 动作（评论/回复/发动态/分享）成功后写一条短时。
 * 只在 --go 成功分支调用；dry-run/失败不要调。幂等键 `bili-action:<type>:<rpid|dynId|bvid|标题>`。
 */
export function recordBiliActionMemory({
  type = 'comment', targetTitle = '', targetBvid = '', text = '', at = Date.now(), id = '',
} = {}) {
  const kind = BILI_ACTION_TYPES.has(type) ? type : 'comment'
  const message = formatBiliActionText({ type: kind, targetTitle, text })
  if (!message) return { ok: false, skipped: 'empty' }
  const anchor = short(id, 80) || short(targetBvid, 20) || short(targetTitle, 60) || localDate(at)
  return write(message, `bili-action:${kind}:${anchor}`, { at })
}

export function recordBiliScoreMemory({ bv = '', score = 0, reason = '', title = '', at = Date.now() } = {}) {
  const id = String(bv ?? '').trim()
  if (!id) return { ok: false, skipped: 'empty' }
  const value = Math.max(0, Math.min(20, Number(score) || 0))
  const text = `《${short(title || id, 100)}》评分 ${value}/20${reason ? `：${short(reason, 120)}` : ''}`
  return write(text, `bili-score:${id}:${localDate(at)}`, { at })
}

// ── P53-R10：AI 歌“听懂了什么”进短时（≤500 字，不写路径/令牌）────────────────
const MUSIC_NOTE_MAX = 500

/** 纯格式化：`在 B站 听懂了《X》：…`（≤500 字；正文脱敏）。抽出来给测试/证据脚本用。 */
export function formatBiliMusicNote({ sourceId = '', title = '', note = '' } = {}) {
  const body = short(redactActionText(note), 420)
  if (!body) return ''
  const name = short(title || sourceId || '一首歌', 70)
  let out = `在 B站 听懂了《${name}》：${body}`
  if (out.length > MUSIC_NOTE_MAX) out = `${out.slice(0, MUSIC_NOTE_MAX - 1)}…`
  return out
}

/**
 * 写一条 B站 音乐短时：key=bili；幂等键 = 来源 + 笔记 hash + 本地日。
 * 没有当前角色/写锁超时静默跳过，不影响 B站 动作。
 */
export function recordBiliMusicNote({ sourceId = '', title = '', note = '', at = Date.now() } = {}) {
  const text = formatBiliMusicNote({ sourceId, title, note })
  if (!text) return { ok: false, skipped: 'empty' }
  const anchor = short(sourceId || title, 80) || localDate(at)
  const digest = crypto.createHash('sha1').update(String(note ?? '')).digest('hex').slice(0, 12)
  return write(text, `bili-music:${anchor}:${digest}:${localDate(at)}`, { at })
}
