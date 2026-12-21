// P47-R7：新旧看视频方案对比测量（**非门禁**）。
//
// 跑法（PowerShell）：
//   $env:PATH = "<用户目录>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin;" + $env:PATH
//   node scripts/measure-bili-storyboard.mjs
//
// 对 31s / 47s / 29min 窗口各跑：
//   - 旧：`watch-video <BV> --uniform --grid 3x3 --no-history`
//   - 新：`watch-video <BV> [--from/--to] --no-history`
// 本地 30s 只跑新（`--local`，固定 `<数据根>/videos/`；跑完删掉复制进去的测试文件）。
//
// 记录：wall time、图数/字节/尺寸、图 token（42px 口径**估算**）、格数、文字字数/token（**估算**）、
// 切点数、档位（auto chose …）、是否降档。写项目外工作区 `../_work/P47/measure/*.json|md`
// （P62-R2：不再写项目内 `_work/P47`，与 FILE-MAP 的口径一致）。
//
// 图片 token 用 `storyboard-plan.imageTokens`（与宿主 42px 计费网格同口径，地板 544²=192、封顶 ~994）。
// 文字 token 只是估算：中文按 1.5 字/token、其它按 4 字/token。不是账单。

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { imageTokens, chooseStoryboardProfile, shouldAutoDowngrade } from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TOOL = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs')
const OUT_DIR = path.join(ROOT, '..', '_work', 'P47', 'measure')
const DATA_HOME = path.join(ROOT, 'data')
const VIDEOS = path.join(DATA_HOME, 'videos')
const LOCAL_SRC = path.join(ROOT, '..', '_work', 'P47', 'samples', 'testsrc2-30s.mp4')
const LOCAL_SRT = path.join(ROOT, '..', '_work', 'P47', 'samples', 'r4-test-sub.srt')
const LOCAL_NAME = 'testsrc2-30s.mp4'

const SAMPLES = [
  { key: 'bili-31s', label: 'BV1jtns6XEvL（31s 纯画面）', bv: 'BV1jtns6XEvL', args: [] },
  { key: 'bili-47s', label: 'BV17qHc6pEA5（47s 有字幕）', bv: 'BV17qHc6pEA5', args: [] },
  { key: 'bili-29min', label: 'BV1saWJ6xEYP（29:15 窗口 05:00–08:00）', bv: 'BV1saWJ6xEYP', args: ['--from', '05:00', '--to', '08:00'] },
]

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
fs.mkdirSync(OUT_DIR, { recursive: true })

function chineseCount(text) {
  return (String(text).match(/[\u3400-\u9fff]/g) ?? []).length
}

/** 文字 token 估算：中文 1.5 字/token，其它 4 字/token。 */
export function estimateTextTokens(text, chinese = chineseCount(text)) {
  const chars = String(text ?? '').replace(/\s+/g, '').length
  const other = Math.max(0, chars - chinese)
  return Math.round(chinese / 1.5 + other / 4)
}

function jpegSize(buf) {
  for (let i = 2; i < buf.length - 8;) {
    if (buf[i] !== 0xff) { i += 1; continue }
    const marker = buf[i + 1]
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    }
    i += 2 + buf.readUInt16BE(i + 2)
  }
  return null
}

function pngSize(buf) {
  if (buf.length < 24 || buf[0] !== 0x89) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function imageMeta(file) {
  try {
    const buf = fs.readFileSync(file)
    const size = file.toLowerCase().endsWith('.png') ? pngSize(buf) : jpegSize(buf)
    if (!size) return { bytes: buf.length, width: 0, height: 0, tokens: 0 }
    return { bytes: buf.length, ...size, tokens: imageTokens(size.width, size.height) }
  } catch {
    return { bytes: 0, width: 0, height: 0, tokens: 0 }
  }
}

function parseImages(stdout) {
  const out = []
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = /^(SHEET|SUBS|STRIP):\s*(.+?)\s*$/.exec(line)
    if (!m) continue
    const file = m[2]
    const meta = imageMeta(file)
    out.push({ kind: m[1], file, ...meta })
  }
  return out
}

function parseRun(stdout, wallMs, mode) {
  const text = String(stdout)
  const cellsMatch = /分镜:\s*(\d+)\s*格/.exec(text)
  const timePoints = /时间点\s*:\s*(.+)/.exec(text)
  const cells = cellsMatch
    ? Number(cellsMatch[1])
    : (timePoints ? timePoints[1].split(/\s+/).filter(Boolean).length : 0)
  const cuts = Number((/切点:\s*(?:窗口内\s*)?(\d+)\s*处/.exec(text) ?? [])[1] ?? 0)
  const profile = (/档位:\s*auto chose\s+([a-z]+)/.exec(text) ?? [])[1] ?? ''
  const images = parseImages(text)
  const imageTokensTotal = images.reduce((n, im) => n + (im.tokens || 0), 0)
  const chars = text.replace(/\s+/g, '').length
  const chinese = chineseCount(text)
  const textTokens = estimateTextTokens(text, chinese)
  return {
    mode,
    wallMs,
    cells,
    cuts,
    profile,
    images,
    imageCount: images.length,
    imageBytes: images.reduce((n, im) => n + im.bytes, 0),
    imageTokens: imageTokensTotal,
    chars,
    chineseChars: chinese,
    textTokens,
    totalTokens: imageTokensTotal + textTokens,
  }
}

function runNode(args, { timeoutMs = 300000 } = {}) {
  const startedAt = Date.now()
  const res = spawnSync(process.execPath, [TOOL, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env },
  })
  const wallMs = Date.now() - startedAt
  const stdout = String(res.stdout ?? '')
  const stderr = String(res.stderr ?? '')
  return { ok: res.status === 0, status: res.status, wallMs, stdout, stderr, error: res.error ? String(res.error?.message ?? res.error) : '' }
}

function writeLog(name, run) {
  const log = [
    `# ${name}`,
    `exit=${run.status} wall=${(run.wallMs / 1000).toFixed(1)}s`,
    '',
    '## stdout',
    run.stdout.trim(),
    '',
    '## stderr',
    run.stderr.trim(),
  ].join('\n')
  fs.writeFileSync(path.join(OUT_DIR, `${name}-${stamp}.log`), `${log}\n`, 'utf8')
}

function oldRunFor(sample) {
  const run = runNode(['watch-video', sample.bv, ...sample.args, '--uniform', '--grid', '3x3', '--no-history'])
  writeLog(`${sample.key}-old`, run)
  return run.ok ? parseRun(run.stdout, run.wallMs, 'old-uniform-3x3') : { mode: 'old-uniform-3x3', ok: false, error: run.stderr.trim().slice(0, 300), wallMs: run.wallMs }
}

function newRunFor(sample) {
  const run = runNode(['watch-video', sample.bv, ...sample.args, '--no-history'])
  writeLog(`${sample.key}-new`, run)
  return run.ok ? parseRun(run.stdout, run.wallMs, 'new-storyboard') : { mode: 'new-storyboard', ok: false, error: run.stderr.trim().slice(0, 300), wallMs: run.wallMs }
}

function fmtTokens(n) { return Number.isFinite(n) ? Math.round(n) : 0 }
function fmtSize(im) { return im.width ? `${im.width}x${im.height}` : '—' }

const rows = []
for (const sample of SAMPLES) {
  process.stdout.write(`\n== ${sample.label} ==\n`)
  const oldRun = oldRunFor(sample)
  process.stdout.write(`  旧 --uniform 3x3: ${oldRun.ok === false ? '失败' : `${oldRun.cells} 格 / ${fmtTokens(oldRun.totalTokens)} token / ${(oldRun.wallMs / 1000).toFixed(1)}s`}\n`)
  const newRun = newRunFor(sample)
  process.stdout.write(`  新 默认分镜: ${newRun.ok === false ? '失败' : `${newRun.cells} 格 / ${fmtTokens(newRun.totalTokens)} token / ${(newRun.wallMs / 1000).toFixed(1)}s`}\n`)
  rows.push({ sample: sample.label, old: oldRun, new: newRun })
}

// 本地 30 秒：只跑新方案（复制到 <数据根>/videos/，跑完删掉测试文件）。
let local = null
if (fs.existsSync(LOCAL_SRC)) {
  fs.mkdirSync(VIDEOS, { recursive: true })
  const video = path.join(VIDEOS, LOCAL_NAME)
  const sidecar = path.join(VIDEOS, 'testsrc2-30s.srt')
  fs.copyFileSync(LOCAL_SRC, video)
  if (fs.existsSync(LOCAL_SRT)) fs.copyFileSync(LOCAL_SRT, sidecar)
  try {
    const run = runNode(['watch-video', '--local', LOCAL_NAME, '--no-history'])
    writeLog('local-30s-new', run)
    local = run.ok
      ? parseRun(run.stdout, run.wallMs, 'new-storyboard-local')
      : { mode: 'new-storyboard-local', ok: false, error: run.stderr.trim().slice(0, 300), wallMs: run.wallMs }
    process.stdout.write(`\n== 本地 testsrc2-30s.mp4 ==\n  新 默认分镜（本地）: ${local.ok === false ? '失败' : `${local.cells} 格 / ${fmtTokens(local.totalTokens)} token / ${(local.wallMs / 1000).toFixed(1)}s`}\n`)
  } finally {
    for (const file of [video, sidecar]) {
      try { if (fs.existsSync(file)) fs.rmSync(file) } catch {}
    }
    try { if (fs.existsSync(VIDEOS) && fs.readdirSync(VIDEOS).length === 0) fs.rmdirSync(VIDEOS) } catch {}
  }
} else {
  process.stdout.write('\n（跳过本地 30s：没有 ../_work/P47/samples/testsrc2-30s.mp4）\n')
}

// ── 降档判定：只在新方案总 token > 旧 1.5 倍且细节没多时降档 ──
const comparisons = rows.map((row) => {
  const oldTotal = row.old?.ok === false ? 0 : row.old.totalTokens
  const newTotal = row.new?.ok === false ? 0 : row.new.totalTokens
  const detailGain = Boolean(row.new?.ok !== false
    && (row.new.cells > (row.old?.cells ?? 0) || row.new.chars > (row.old?.chars ?? 0) * 1.2))
  const downgrade = shouldAutoDowngrade({ newTokens: newTotal, oldTokens: oldTotal, detailGain })
  return { sample: row.sample, oldTokens: oldTotal, newTokens: newTotal, oldChars: row.old?.chars ?? 0, newChars: row.new?.chars ?? 0, detailGain, downgrade }
})
const anyDowngrade = comparisons.some((c) => c.downgrade)

const summary = {
  at: new Date().toISOString(),
  stamp,
  note: '图 token 按宿主 42px 口径估算（地板 544²=192、封顶 ~994）；文字 token 按中文 1.5 字/token、其它 4 字/token 估算；不是账单。',
  defaults: {
    profileFor: {
      '31s/47s/本地 30s': chooseStoryboardProfile({ duration: 47 }).name,
      '29min 窗口 3min': chooseStoryboardProfile({ duration: 180 }).name,
    },
    profileTable: Object.fromEntries(Object.entries({ detail: chooseStoryboardProfile({ duration: 47 }), standard: chooseStoryboardProfile({ duration: 180 }), long: chooseStoryboardProfile({ duration: 1755 }) }).map(([k, v]) => [k, v])),
  },
  rows,
  comparisons,
  local,
  anyDowngrade,
  autoDowngradeApplied: false,
  conclusion: anyDowngrade
    ? '新方案总 token 超过旧 1.5 倍且细节没多；默认应降一档（见 R7.md 记录）。'
    : '新方案总 token 未超过旧 1.5 倍（多数更便宜）；默认档保持，无需降档。',
}

fs.writeFileSync(path.join(OUT_DIR, `measure-${stamp}.json`), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

const md = []
md.push(`# P47-R7 新旧看视频方案测量（${new Date().toISOString().slice(0, 10)}）`)
md.push('')
md.push('> 非门禁脚本：`scripts/measure-bili-storyboard.mjs`。图 token 按宿主 **42px 口径估算**（地板 544²=192、封顶 ~994）；')
md.push('> 文字 token 按中文 1.5 字/token、其它 4 字/token **估算**；不是账单。')
md.push('> 运行：`node scripts/measure-bili-storyboard.mjs`（需联网取 B站 直链；30s 本地样本在项目外 `../_work/P47/samples/`）。')
md.push('')
md.push('| 样片 | 方案 | 格数 | 图数 | 图字节 | 图尺寸 | 图 token（估算） | 文字字数（中文） | 文字 token（估算） | 合计（估算） | wall | 切点 | 档位 |')
md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
const addRow = (label, mode, run) => {
  if (!run || run.ok === false) { md.push(`| ${label} | ${mode} | — | — | — | — | — | — | — | — | 失败 | — | — |`); return }
  const sizes = run.images.map((im) => `${im.kind} ${fmtSize(im)}`).join('<br>') || '—'
  md.push(`| ${label} | ${mode} | ${run.cells} | ${run.imageCount} | ${run.imageBytes.toLocaleString('en-US')} | ${sizes} | ${run.imageTokens} | ${run.chars.toLocaleString('en-US')}（${run.chineseChars.toLocaleString('en-US')}） | ${run.textTokens} | **${fmtTokens(run.totalTokens)}** | ${(run.wallMs / 1000).toFixed(1)}s | ${run.cuts} | ${run.profile || '—'} |`)
}
for (const row of rows) {
  addRow(row.sample, '旧 `--uniform` 3×3', row.old)
  addRow(row.sample, '新 默认分镜', row.new)
}
if (local) addRow('本地 testsrc2-30s.mp4（有 sidecar）', '新 默认分镜', local)

md.push('')
md.push('## 对比与降档')
md.push('')
md.push('| 样片 | 旧合计（估算） | 新合计（估算） | 新/旧 | 旧字数 | 新字数 | 细节更多？ | 是否应降档 |')
md.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
for (const c of comparisons) {
  const ratio = c.oldTokens > 0 ? (c.newTokens / c.oldTokens).toFixed(2) : '—'
  md.push(`| ${c.sample} | ${c.oldTokens} | ${c.newTokens} | ${ratio}× | ${c.oldChars.toLocaleString('en-US')} | ${c.newChars.toLocaleString('en-US')} | ${c.detailGain ? '是（格数或清单更长）' : '否'} | ${c.downgrade ? '**是**' : '否'} |`)
}
md.push('')
md.push(`**结论**：${summary.conclusion}`)
md.push('')
md.push('默认档（纯函数 `chooseStoryboardProfile`）：≤90s → `detail`（上限 12 格 / 预算 640k）；≤900s → `standard`（20 格 / 640k）；更长 → `long`（24 格 / 480k）。')
md.push('实际格数仍由 `suggestCells` 按时长/运动给出，档位只封顶。`--max-cells` / `--budget` 可手动覆盖。')
md.push('')
md.push('## 复现')
md.push('')
md.push('```powershell')
md.push('$env:PATH = "C:\\Users\\<本机用户名>\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin;" + $env:PATH')
md.push(`node scripts/measure-bili-storyboard.mjs`)
md.push('```')
md.push('')
md.push(`原始数据：\`../_work/P47/measure/measure-${stamp}.json\`；逐条 stdout：同目录 \`*-${stamp}.log\`。`)

fs.writeFileSync(path.join(OUT_DIR, `summary-${stamp}.md`), `${md.join('\n')}\n`, 'utf8')
process.stdout.write(`\n✅ 测量完成：../_work/P47/measure/measure-${stamp}.json / summary-${stamp}.md\n`)
