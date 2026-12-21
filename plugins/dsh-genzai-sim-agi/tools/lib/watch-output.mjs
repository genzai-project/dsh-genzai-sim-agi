/**
 * @file watch-output.mjs
 * @role P49-R3：`bili-watch` stdout 的 STATS 解析/人话行/转发白名单（debrief 复用）。
 * @exports parseStatsLine, formatStatsHuman, shouldForwardWatchLine, FORWARD_RE
 * @note 纯函数；`PROGRESS` 明确不转发（人读噪音，MCP 文本预算有限）。
 */

/** debrief 只转发这些前缀（保留 P47 的旧行 + P49 新增 STATS/SLOW/LINES/AT）。 */
export const FORWARD_RE = /^(SHEET|SUBS|STRIP|INDEX|看视频方式|档位:|分镜:|切点:|可读性:|扫描:|实际画质|取帧方式|取源方式|字幕:|字幕对齐:|STATS:|SLOW:|LINES:|AT:)/

/** `STATS: scan=1.2 plan=0.1 …` → `{scan:1.2, plan:0.1, …, aborted:'deadline'}`；不是 STATS 行返回 null。 */
export function parseStatsLine(line) {
  const m = /^STATS:\s*(.*)$/.exec(String(line ?? '').trim())
  if (!m) return null
  const out = {}
  for (const part of m[1].split(/\s+/)) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const key = part.slice(0, at)
    const raw = part.slice(at + 1)
    out[key] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw
  }
  return Object.keys(out).length ? out : null
}

/** 人话耗时行；`cells` 由 debrief 从 `分镜:` 行带进来（STATS 本身没有格数）。 */
export function formatStatsHuman(stats, { cells = 0 } = {}) {
  const s = stats ?? {}
  const total = Number(s.total) || 0
  const scan = Number(s.scan) || 0
  const render = Number(s.render) || 0
  const token = Number(s.tokens) || 0
  const bytes = Number(s.bytes) || 0
  const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`
  const count = Number(cells) || 0
  const aborted = s.aborted ? ` · 超时回退（${s.aborted}）` : ''
  return `耗时: 总 ${total.toFixed(1)}s（扫描 ${scan.toFixed(1)}s / 渲染 ${render.toFixed(1)}s）· ${count} 格 · ${token} token · 图 ${size}${aborted}`
}

/** 这行要不要转发给 debrief 的输出（`PROGRESS` 不转）。 */
export function shouldForwardWatchLine(line) {
  return FORWARD_RE.test(String(line ?? '').trim())
}
