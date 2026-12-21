/**
 * @file subtitle-source.mjs
 * @role 字幕源：B站 官方/AI 字幕（WBI）、本地 `.srt/.ass/.vtt`、`--subtitle-file`（JSON/txt）、
 *       逐格对齐、文字清单（INDEX）、硬字幕粗判。
 * @exports MIXIN_TAB, BILI_LAN_PREFER, biliMixin, biliWbiQuery, pickBiliSubtitle,
 *          normalizeBiliSubtitleBody, fetchBiliSubtitleLines,
 *          parseSrt, parseAss, parseVtt, parseTaggedText, parseSubtitleJson, parseSubtitleContent,
 *          loadSubtitleFile, loadSidecar, truncateAtSentence, alignLinesToCells, formatIndex,
 *          dedupeSubtitleLines, pickStripLines, stripTimesFromLines,
 *          clockText, hardSubScore, likelyHardSubs, MAX_INDEX_CHARS
 * @note 纯解析/对齐函数零 IO（测试可离线跑）；B站 请求只读、失败返回空 + 原因，不阻塞画面。
 *       WBI 签名与字幕选择顺序从 `debrief.mjs` 抽出共用（同一套 mixin 表 / `ai-zh → zh-CN → 第一条`），
 *       debrief 与 bili-watch 都走这里，避免两份实现漂移。
 *       清单格式按 docs/P47-PLAN §3.5；每格 120 字、总清单按 MCP 文本预算封顶、截断落句末。
 */
import crypto from 'node:crypto'
import { apiHeaders, loadCredentials } from './video-source.mjs'

/** B站 WBI 混淆表（与其它脚本一致；只在签名时用，不是密钥）。 */
export const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19,
  29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

/** 字幕轨优先级：先 AI 中文，再站方中文，再任意（与原 debrief 一致）。 */
export const BILI_LAN_PREFER = ['ai-zh', 'zh-CN', 'zh-Hans', 'zh', 'ai-zh-Hans']

/** MCP 文本预算（P49-R3 从 6000 放宽到 8000）；清单单独封顶留点余量给其它行。 */


function timeoutSignal(ms) {
  const n = Math.max(1000, Number(ms) || 15000)
  return AbortSignal.timeout ? AbortSignal.timeout(n) : undefined
}

/* ───────────────────────────── B站 字幕（WBI） ───────────────────────────── */

/** 取 wbi_img 的 key（`.../xxx.png` → `xxx`）。 */
const keyOf = (url) => {
  const s = String(url ?? '')
  return s.slice(s.lastIndexOf('/') + 1, s.lastIndexOf('.'))
}

/** nav 响应 → mixin 串（32 位）；拿不到返回空串。 */
export function biliMixin(nav) {
  const img = nav?.data?.wbi_img?.img_url ?? ''
  const sub = nav?.data?.wbi_img?.sub_url ?? ''
  const raw = keyOf(img) + keyOf(sub)
  if (!raw) return ''
  return MIXIN_TAB.map((i) => raw[i] ?? '').join('').slice(0, 32)
}

/**
 * WBI 查询串（含 w_rid）。纯函数（`now` 可注入，测试可钉死签名输入形状）。
 * @param {object} params
 * @param {string} mixin
 */
export function biliWbiQuery(params, mixin, { now = Date.now() } = {}) {
  const wts = Math.round(Number(now) / 1000)
  const all = { ...params, wts }
  const q = Object.keys(all).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  const rid = crypto.createHash('md5').update(q + String(mixin ?? '')).digest('hex')
  return `${q}&w_rid=${rid}`
}

/** 从字幕轨清单里挑一条：按优先级找 lan，找不到用第一条。纯函数。 */
export function pickBiliSubtitle(subs, prefer = BILI_LAN_PREFER) {
  const list = Array.isArray(subs) ? subs.filter((s) => s && s.subtitle_url) : []
  if (!list.length) return null
  for (const lan of prefer) {
    const hit = list.find((s) => s.lan === lan)
    if (hit) return hit
  }
  return list[0]
}

/** B站 字幕体 → `{from,to,text}`；丢掉空行/坏时间。纯函数。 */
export function normalizeBiliSubtitleBody(body) {
  const out = []
  for (const item of Array.isArray(body) ? body : []) {
    const from = Number(item?.from)
    const toRaw = Number(item?.to)
    const text = String(item?.content ?? item?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!Number.isFinite(from) || !text) continue
    const to = Number.isFinite(toRaw) && toRaw > from ? toRaw : from + 3
    out.push({ from: Math.max(0, from), to, text })
  }
  return out.sort((a, b) => a.from - b.from)
}

function absoluteUrl(url) {
  const s = String(url ?? '')
  if (/^https?:\/\//i.test(s)) return s
  if (s.startsWith('//')) return `https:${s}`
  return `https:${s.startsWith('/') ? '' : '/'}${s}`
}

/**
 * 拉一条视频的官方/AI 字幕。
 *
 * 失败不抛：返回 `{ok:false, lines:[], source:'', error}`，调用方照出画面，输出里说明"无字幕源"。
 *
 * @param {string} bvid
 * @param {{cid?:number|string, headers?:object, fetchImpl?:Function, timeoutMs?:number,
 *          prefer?:string[]}} opts
 * @returns {Promise<{ok:boolean, lines:Array<{from:number,to:number,text:string}>, source:string,
 *          lan?:string, error?:string}>}
 */
export async function fetchBiliSubtitleLines(bvid, {
  cid, headers = null, fetchImpl = fetch, timeoutMs = 15000, prefer = BILI_LAN_PREFER,
} = {}) {
  const bv = String(bvid ?? '').trim()
  if (!bv) return { ok: false, lines: [], source: '', error: '缺少 BV 号' }
  const head = headers ?? apiHeaders(loadCredentials(), `https://www.bilibili.com/video/${bv}/`)
  const jget = async (url) => {
    const res = await fetchImpl(url, { headers: head, signal: timeoutSignal(timeoutMs) })
    return { res, json: await res.json() }
  }
  try {
    const nav = (await jget('https://api.bilibili.com/x/web-interface/nav')).json
    const mixin = biliMixin(nav)
    if (!mixin) return { ok: false, lines: [], source: '', error: 'WBI 材料没拿到（nav 没有 wbi_img）' }
    const query = biliWbiQuery({ bvid: bv, cid: cid ?? 0 }, mixin)
    const player = await jget(`https://api.bilibili.com/x/player/wbi/v2?${query}`)
    if (player.json?.code !== 0) {
      return { ok: false, lines: [], source: '', error: `player/wbi/v2 code=${player.json?.code ?? '?'}` }
    }
    const pick = pickBiliSubtitle(player.json?.data?.subtitle?.subtitles, prefer)
    if (!pick) return { ok: false, lines: [], source: '', error: '这条视频没有字幕轨' }
    const url = absoluteUrl(pick.subtitle_url)
    const sub = await fetchImpl(url, { headers: head, signal: timeoutSignal(timeoutMs) })
    if (!sub.ok) return { ok: false, lines: [], source: '', error: `字幕文件 HTTP ${sub.status}` }
    const payload = JSON.parse(await sub.text())
    const lines = normalizeBiliSubtitleBody(payload?.body ?? [])
    if (!lines.length) return { ok: false, lines: [], source: '', error: '字幕体为空' }
    return { ok: true, lines, source: `bili-${pick.lan || 'sub'}`, lan: pick.lan ?? '' }
  } catch (error) {
    return { ok: false, lines: [], source: '', error: String(error?.message ?? error).slice(0, 200) }
  }
}

/* ── 通用字幕解析/对齐/清单/硬字幕粗判（从 subtitle-source.mjs 拆出，保持 re-export 兼容） ── */
export * from './video/subtitles.mjs'
