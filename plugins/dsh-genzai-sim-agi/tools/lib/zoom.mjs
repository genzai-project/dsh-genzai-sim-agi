/**
 * @file zoom.mjs
 * @role P49-R2：单帧放大（--at/--cell）的纯逻辑：选格/角标文案/分辨率说明/产物命名。
 * @exports pickZoomTarget, zoomBadgeLabel, resolutionNote, zoomFileName
 * @note 零 IO。命令脚本只负责取帧/编码/记账；选格与文案在这里，测试可离线钉死。
 */
import { clockText } from './subtitle-source.mjs'

/**
 * 选目标格（1 起）或时间点。
 * - `cell` 给了：按 `index` 找格；超出返回 `CELL_RANGE`。
 * - 否则 `at`（原片绝对秒）：落在 [from,to) 的格；越界/末尾取最后一格。
 * @returns {{ok:true, rect:object, atAbs:number, cellIndex:number}|{ok:false, code:string, error:string}}
 */
export function pickZoomTarget({ cells = [], cell = null, at = null, offset = 0 } = {}) {
  const list = Array.isArray(cells) ? cells : []
  if (!list.length) return { ok: false, code: 'NO_CELLS', error: '分镜规划没有格' }
  const shift = Number(offset) || 0
  if (cell != null) {
    const hit = list.find((item) => Number(item.index) === Number(cell))
    if (!hit) return { ok: false, code: 'CELL_RANGE', error: `--cell ${cell} 超出（本片 ${list.length} 格）` }
    const frameAt = hit.frameAt != null ? Number(hit.frameAt) : (Number(hit.from) + Number(hit.to)) / 2
    return { ok: true, rect: hit, atAbs: shift + frameAt, cellIndex: Math.max(1, Number(hit.index) || 1) }
  }
  const hasAt = at != null && String(at).trim() !== '' && Number.isFinite(Number(at))
  if (!hasAt) return { ok: false, code: 'BAD_AT', error: '--at 不是合法时间' }
  const t = Number(at)
  const hit = list.find((item) => t >= shift + Number(item.from) - 1e-6 && t < shift + Number(item.to) - 1e-9)
    ?? list[list.length - 1]
  return { ok: true, rect: hit, atAbs: t, cellIndex: Math.max(1, Number(hit.index) || 1) }
}

/** 图上角标：点阵字体只认数字/冒号/空格，所以是 `03:29 5`（中文在 AT: 行）。 */
export function zoomBadgeLabel({ atSec = 0, cellIndex = 1 } = {}) {
  return `${clockText(atSec)} ${Math.max(1, Math.round(Number(cellIndex) || 1))}`
}

/** 单帧分辨率说明：≤720p 明确写「源只有 N P / 不放大」。 */
export function resolutionNote(width, height) {
  const w = Math.round(Number(width) || 0)
  const h = Math.round(Number(height) || 0)
  if (h > 0 && h <= 720) return `源只有 ${h}P（按原生 ${w}x${h} 出，不放大）`
  return `${w}x${h}`
}

/** zoom 产物名：`<watchId>-<stamp>-zoom.jpg`。 */
export function zoomFileName(watchId, stamp) {
  return `${watchId}-${stamp}-zoom.jpg`
}
