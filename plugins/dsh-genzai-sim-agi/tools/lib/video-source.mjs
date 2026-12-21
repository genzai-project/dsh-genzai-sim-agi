/**
 * @file video-source.mjs
 * @role B站 视频取源：view/playurl 拿直链 + 给 ffmpeg 的请求头 + 流式下载（回退路径）。
 * @exports UA, loadCredentials, apiHeaders, ffmpegHeaders, qualityText,
 *          pickDashVideo, pickPlayFallbacks, nextLowerQuality,
 *          resolvePlayInfo, resolvePlayInfoHigh, downloadToFile, sourceForPlay, fallbackSourcesForPlay
 * @note 抽帧默认**不下载**：ffmpeg 直接对着签名直链 seek（R1 实测 31s/9 帧 8.4s）。
 *       下载只在直链读不了、或用户显式 `--keep-mp4` 时发生，而且有体积/超时上限。
 */
import fs from 'node:fs'
import path from 'node:path'
import { accountBili } from './state-paths.mjs'

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const REFERER = 'https://www.bilibili.com/'

const QUALITY = { 16: '360P', 32: '480P', 64: '720P', 80: '1080P' }
export function qualityText(qn) {
  return QUALITY[qn] ?? String(qn ?? '?')
}

/** 读账号 cookie；文件缺失/坏 JSON 不抛，返回空对象（部分视频不要 cookie 也能看）。 */
export function loadCredentials(file = accountBili('credentials.json')) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      sessdata: String(raw.sessdata ?? ''),
      bili_jct: String(raw.bili_jct ?? ''),
      buvid3: String(raw.buvid3 ?? ''),
    }
  } catch {
    return { sessdata: '', bili_jct: '', buvid3: '' }
  }
}

export function cookieFor(cred) {
  const parts = []
  if (cred?.sessdata) parts.push(`SESSDATA=${cred.sessdata}`)
  if (cred?.bili_jct) parts.push(`bili_jct=${cred.bili_jct}`)
  if (cred?.buvid3) parts.push(`buvid3=${cred.buvid3}`)
  return parts.join('; ')
}

/** API 请求头（view / playurl 用；带 cookie）。 */
export function apiHeaders(cred, referer = REFERER) {
  const cookie = cookieFor(cred)
  return { 'user-agent': UA, referer, ...(cookie ? { cookie } : {}) }
}

/**
 * ffmpeg `-headers` 需要的单串（CRLF 分隔）。
 * R1 实测：只带 Referer + UA 就能读直链；cookie 作为可选补强（大会员/受限内容）。
 */
export function ffmpegHeaders({ referer = REFERER, userAgent = UA, cookie = '' } = {}) {
  const lines = [`Referer: ${referer}`, `User-Agent: ${userAgent}`]
  if (cookie) lines.push(`Cookie: ${cookie}`)
  return lines.join('\r\n')
}

function timeoutSignal(ms) {
  const n = Math.max(1000, Number(ms) || 20000)
  return AbortSignal.timeout ? AbortSignal.timeout(n) : undefined
}

async function fetchJson(fetchImpl, url, headers, timeoutMs) {
  const res = await fetchImpl(url, { headers, signal: timeoutSignal(timeoutMs) })
  return res.json()
}

/** 画质档位从高到低（B站 qn）；只用来算“低一档”，不改变默认取源。 */
export const QUALITY_ORDER = Object.freeze([80, 74, 64, 32, 16])

/** `accept_quality` 里比 `quality` 低一档的最高档；没有返回 0。纯函数。 */
export function nextLowerQuality(quality, acceptQuality = []) {
  const q = Number(quality) || 0
  const list = [...new Set((Array.isArray(acceptQuality) ? acceptQuality : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => b - a)
  return list.find((n) => n < q) ?? 0
}

/** durl 的 backup_url 归一成去重数组（兼容 backupUrl 与相对协议）。 */
function backupUrlsOf(entry) {
  const raw = entry?.backup_url ?? entry?.backupUrl ?? []
  const list = Array.isArray(raw) ? raw : [raw]
  return [...new Set(list.map((u) => String(u ?? '')).filter(Boolean))]
}

/**
 * 纯函数：从 `data.dash.video[]` 选最高视频流。
 * - 优先 qn=80（1080P）；没有 80 时取现有最高 qn；
 * - 同一 qn 优先 avc1（codecid 7 / codecs avc1，可解码性最好），否则第一条；
 * - 没有可用 baseUrl 的条目忽略；返回 null 表示没有 dash 流。
 * @returns {{url:string, qn:number, width:number, height:number, qualityText:string,
 *            codecid:number|null, codecs:string, backupUrls:string[]}|null}
 */
export function pickDashVideo(videos = []) {
  const list = (Array.isArray(videos) ? videos : [])
    .map((v) => {
      const url = String(v?.baseUrl ?? v?.base_url ?? v?.url ?? '')
      const qn = Number(v?.id) || 0
      const width = Number(v?.width) || 0
      const height = Number(v?.height) || 0
      const codecs = String(v?.codecs ?? v?.codec ?? '')
      return {
        url,
        qn,
        width,
        height,
        codecid: Number(v?.codecid) || null,
        codecs,
        mimeType: String(v?.mimeType ?? v?.mime_type ?? ''),
        backupUrls: backupUrlsOf(v),
      }
    })
    .filter((v) => v.url && v.qn > 0)
  if (!list.length) return null
  const preferred = list.filter((v) => v.qn === 80)
  const pool = preferred.length
    ? preferred
    : list.filter((v) => v.qn === Math.max(...list.map((item) => item.qn)))
  const isAvc = (v) => Number(v.codecid) === 7
    || /avc1/i.test(v.codecs)
    || /avc1/i.test(v.mimeType)
  const picked = pool.find(isAvc) ?? pool[0]
  return { ...picked, qualityText: qualityText(picked.qn) }
}

/**
 * 纯函数：组慢源 fallback 列表（最多 `max` 个，默认 2）。
 * 顺序：durl 的 backup_url 优先（同 qn，换 CDN），最后一个位置留给“低一档”的新直链。
 * 去重（不重复主 URL），空 URL 丢弃。
 * @returns {Array<{url:string, qn:number|null}>}
 */
export function pickPlayFallbacks({ url = '', quality = null, backupUrls = [], lower = null, max = 2 } = {}) {
  const limit = Math.max(0, Math.round(Number(max) || 2))
  if (!limit) return []
  const out = []
  const seen = new Set([String(url ?? '')])
  const reserve = lower?.url ? 1 : 0
  for (const raw of Array.isArray(backupUrls) ? backupUrls : []) {
    const u = String(raw ?? '')
    if (!u || seen.has(u)) continue
    if (out.length >= Math.max(0, limit - reserve)) break
    out.push({ url: u, qn: Number(quality) || null })
    seen.add(u)
  }
  if (lower?.url) {
    const u = String(lower.url)
    if (!seen.has(u) && out.length < limit) out.push({ url: u, qn: Number(lower.qn) || null })
  }
  return out.slice(0, limit)
}

/**
 * view + playurl（fnval=1，默认 720P 路径）。
 * `fallbacks`：durl 的 backup_url + 比当前画质低一档的直链（最多 2 个），给逐点取帧失败时换源。
 * @returns {Promise<{ok:true, info:object}|{ok:false, code:string, error:string}>}
 */
export async function resolvePlayInfo(bvid, {
  fetchImpl = fetch, timeoutMs = 20000, credentials, withFallbacks = true,
} = {}) {
  const cred = credentials ?? loadCredentials()
  const headers = apiHeaders(cred, `https://www.bilibili.com/video/${bvid}/`)
  let view
  let play
  try {
    view = await fetchJson(fetchImpl, `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, headers, timeoutMs)
  } catch (error) {
    return { ok: false, code: 'BILI_SOURCE_TIMEOUT', error: `取视频信息失败：${error?.message ?? error}` }
  }
  if (view?.code !== 0) {
    return { ok: false, code: 'BILI_VIEW_FAILED', error: `view 失败 code=${view?.code} ${view?.message ?? ''}`.trim() }
  }
  const d = view.data
  try {
    play = await fetchJson(
      fetchImpl,
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${d.cid}&qn=80&fnval=1&platform=pc&high_quality=1`,
      headers,
      timeoutMs,
    )
  } catch (error) {
    return { ok: false, code: 'BILI_SOURCE_TIMEOUT', error: `取直链失败：${error?.message ?? error}` }
  }
  const durl = play?.data?.durl?.[0]
  const url = durl?.url
  if (!url) {
    return {
      ok: false,
      code: 'BILI_PLAYURL_FAILED',
      error: `没拿到直链（code=${play?.code ?? '?'}）——有些视频要登录、只有 dash 流，或已下架`,
    }
  }
  const quality = Number(play.data.quality) || null
  let lower = null
  const lowerQn = withFallbacks ? nextLowerQuality(quality, play.data.accept_quality) : 0
  if (lowerQn > 0) {
    try {
      const low = await fetchJson(
        fetchImpl,
        `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${d.cid}&qn=${lowerQn}&fnval=1&platform=pc&high_quality=1`,
        headers,
        Math.min(timeoutMs, 10000),
      )
      const lowUrl = low?.data?.durl?.[0]?.url
      if (lowUrl && lowUrl !== url) lower = { url: lowUrl, qn: Number(low.data.quality) || lowerQn }
    } catch {
      // 低一档拿不到不影响主路径：fallbacks 只剩 backup_url。
    }
  }
  const fallbacks = withFallbacks
    ? pickPlayFallbacks({ url, quality, backupUrls: backupUrlsOf(durl), lower })
    : []
  return {
    ok: true,
    info: {
      bvid,
      aid: String(d.aid ?? ''),
      cid: d.cid,
      title: String(d.title ?? ''),
      owner: String(d.owner?.name ?? ''),
      upMid: String(d.owner?.mid ?? ''),
      duration: Number(d.duration) || 0,
      tname: String(d.tname ?? ''),
      tid: Number(d.tid) || 0,
      desc: String(d.desc ?? ''),
      tags: String(d.tag ?? '').split(/[,，]/).map((item) => item.trim()).filter(Boolean),
      quality,
      qualityText: qualityText(quality),
      size: Number(durl?.size) || null,
      url,
      fallbacks,
      headers: { referer: `https://www.bilibili.com/video/${bvid}/`, userAgent: UA },
      cookie: cookieFor(cred),
    },
  }
}

/**
 * view + playurl（fnval=16，DASH 最高视频流）。只给 `--at/--cell` 与 `--hd` 用；默认分镜仍走 720P。
 * 只取画面（不取 dash.audio）；没有 dash 流返回 `BILI_DASH_UNAVAILABLE`，调用方回退 720P。
 * @returns {Promise<{ok:true, info:object}|{ok:false, code:string, error:string}>}
 */
export async function resolvePlayInfoHigh(bvid, { fetchImpl = fetch, timeoutMs = 20000, credentials } = {}) {
  const cred = credentials ?? loadCredentials()
  const headers = apiHeaders(cred, `https://www.bilibili.com/video/${bvid}/`)
  let view
  let play
  try {
    view = await fetchJson(fetchImpl, `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, headers, timeoutMs)
  } catch (error) {
    return { ok: false, code: 'BILI_SOURCE_TIMEOUT', error: `取视频信息失败：${error?.message ?? error}` }
  }
  if (view?.code !== 0) {
    return { ok: false, code: 'BILI_VIEW_FAILED', error: `view 失败 code=${view?.code} ${view?.message ?? ''}`.trim() }
  }
  const d = view.data
  try {
    play = await fetchJson(
      fetchImpl,
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${d.cid}&qn=80&fnval=16&platform=pc&high_quality=1`,
      headers,
      timeoutMs,
    )
  } catch (error) {
    return { ok: false, code: 'BILI_SOURCE_TIMEOUT', error: `取高清直链失败：${error?.message ?? error}` }
  }
  const picked = pickDashVideo(play?.data?.dash?.video)
  if (!picked) {
    return {
      ok: false,
      code: 'BILI_DASH_UNAVAILABLE',
      error: `没有可用的 DASH 视频流（code=${play?.code ?? '?'}）——可能需要登录，或这条只有 MP4`,
    }
  }
  const fallbacks = pickPlayFallbacks({
    url: picked.url, quality: picked.qn, backupUrls: picked.backupUrls, max: 2,
  })
  return {
    ok: true,
    info: {
      bvid,
      aid: String(d.aid ?? ''),
      cid: d.cid,
      title: String(d.title ?? ''),
      owner: String(d.owner?.name ?? ''),
      upMid: String(d.owner?.mid ?? ''),
      duration: Number(d.duration) || 0,
      tname: String(d.tname ?? ''),
      tid: Number(d.tid) || 0,
      desc: String(d.desc ?? ''),
      tags: String(d.tag ?? '').split(/[,，]/).map((item) => item.trim()).filter(Boolean),
      quality: picked.qn,
      qualityText: picked.qualityText,
      size: null,
      url: picked.url,
      width: picked.width,
      height: picked.height,
      dash: true,
      fallbacks,
      headers: { referer: `https://www.bilibili.com/video/${bvid}/`, userAgent: UA },
      cookie: cookieFor(cred),
    },
  }
}

/**
 * R10：B站 视频标签（`/x/tag/archive/tags`）。失败返回空数组，不阻塞看片/材料。
 * @returns {Promise<string[]>}
 */
export async function fetchArchiveTags(bvid, { fetchImpl = fetch, timeoutMs = 5000, credentials } = {}) {
  const id = String(bvid ?? '').trim()
  if (!id) return []
  const cred = credentials ?? loadCredentials()
  const headers = apiHeaders(cred, `https://www.bilibili.com/video/${id}/`)
  try {
    const data = await fetchJson(fetchImpl, `https://api.bilibili.com/x/tag/archive/tags?bvid=${id}`, headers, timeoutMs)
    if (data?.code !== 0 || !Array.isArray(data.data)) return []
    return data.data.map((item) => String(item?.tag_name ?? '').trim()).filter(Boolean)
  } catch {
    return []
  }
}

/** 给 frames.mjs 用的取源描述（url + ffmpeg 头）。 */export function sourceForPlay(info) {
  return {
    kind: 'url',
    url: info.url,
    headers: ffmpegHeaders({ referer: info.headers?.referer ?? REFERER, userAgent: info.headers?.userAgent ?? UA, cookie: info.cookie ?? '' }),
  }
}

/**
 * P49-R4：把 `info.fallbacks` 变成 renderStoryboard 能直接用的取源数组（带 qn 供 SLOW 行显示）。
 * 主 URL 不重复放进来；没有 fallback 时返回空数组。
 */
export function fallbackSourcesForPlay(info) {
  const headers = ffmpegHeaders({
    referer: info?.headers?.referer ?? REFERER,
    userAgent: info?.headers?.userAgent ?? UA,
    cookie: info?.cookie ?? '',
  })
  return (Array.isArray(info?.fallbacks) ? info.fallbacks : [])
    .filter((item) => item && item.url && item.url !== info?.url)
    .map((item) => ({ kind: 'url', url: item.url, headers, qn: Number(item.qn) || null }))
}

/**
 * 流式下载（回退路径 / --keep-mp4）：边下边写盘，超限/超时立刻停，不把整条视频塞进内存。
 * @returns {Promise<{ok:true, bytes:number}|{ok:false, code:string, error:string, bytes?:number}>}
 */
export async function downloadToFile(url, file, {
  headers = {},
  maxBytes = 200 * 1024 * 1024,
  timeoutMs = 240000,
  fetchImpl = fetch,
} = {}) {
  const dir = path.dirname(file)
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  let res
  try {
    res = await fetchImpl(url, { headers, signal: timeoutSignal(timeoutMs) })
  } catch (error) {
    return { ok: false, code: 'BILI_DOWNLOAD_TIMEOUT', error: `下载失败：${error?.message ?? error}` }
  }
  if (!res.ok) return { ok: false, code: 'BILI_DOWNLOAD_HTTP', error: `下载失败 HTTP ${res.status}` }
  const limit = Math.max(1, Number(maxBytes) || 0)
  const fd = fs.openSync(file, 'w')
  let bytes = 0
  try {
    for await (const chunk of res.body) {
      bytes += chunk.length
      if (bytes > limit) {
        try { fs.closeSync(fd) } catch {}
        try { fs.rmSync(file, { force: true }) } catch {}
        return { ok: false, code: 'BILI_DOWNLOAD_TOO_LARGE', error: `原片超过 ${(limit / 1024 / 1024).toFixed(0)}MB 上限（--max-mb 可调）`, bytes }
      }
      fs.writeSync(fd, chunk)
    }
    fs.closeSync(fd)
    return { ok: true, bytes }
  } catch (error) {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(file, { force: true }) } catch {}
    return { ok: false, code: 'BILI_DOWNLOAD_FAILED', error: `下载中断：${error?.message ?? error}`, bytes }
  }
}
