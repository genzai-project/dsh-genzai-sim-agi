// P49-R4：单次顺序取帧（纯函数 + 本地 ffmpeg 冒烟）+ 逐点慢源 fallback/跳过。
// 不联网、不碰真实 data/：临时片在项目外 _work/.tmp-tests 生成，产物写临时目录。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ffmpegPath } from '../plugins/dsh-genzai-sim-agi/tools/lib/ffmpeg.mjs'
import {
  parseAvgFrameRate, probeAvgFrameRate, frameNumbersForTimes, buildSelectExpr,
  extractSequentialRaw, renderStoryboardSequential, renderStripSequential, resizeCover,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/sequential-frames.mjs'
import { renderStoryboard } from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-render.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
let passed = 0
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1) }
  passed += 1
}
const close = (a, b, eps = 1e-6) => Math.abs(Number(a) - Number(b)) <= eps

// ── fps 解析 ──
ok(close(parseAvgFrameRate('Stream #0:0: Video: h264, 1280x720, 30 fps, 30 tbr'), 30), 'ffmpeg 30 fps')
ok(close(parseAvgFrameRate('avg_frame_rate=30000/1001'), 30000 / 1001), 'ffprobe avg_frame_rate 29.97')
ok(parseAvgFrameRate('no fps here') === 0 && parseAvgFrameRate('') === 0, '读不到返回 0')

// ── 帧号：round((t-start)*fps)、去重、窗口夹紧 ──
{
  const map = frameNumbersForTimes([1, 2.5, 4], { start: 0, span: 6, fps: 30 })
  ok(JSON.stringify(map.numbers) === '[30,75,120]', '时间点 → 帧号', JSON.stringify(map.numbers))
  ok(map.entries.length === 3 && map.entries[1].n === 75, 'entries 与入参一一对应')
  const dup = frameNumbersForTimes([1, 1.005, 1.01], { start: 0, span: 6, fps: 30 })
  ok(dup.numbers.length === 1 && dup.numbers[0] === 30, '同一帧去重')
  const clamped = frameNumbersForTimes([10], { start: 0, span: 6, fps: 30 })
  ok(clamped.numbers[0] === 179, '窗口末尾夹到 span*fps-1', String(clamped.numbers[0]))
  const windowed = frameNumbersForTimes([301, 305], { start: 300, span: 10, fps: 30 })
  ok(JSON.stringify(windowed.numbers) === '[30,150]', '窗口相对帧号', JSON.stringify(windowed.numbers))
  const bad = frameNumbersForTimes([NaN, 'x'], { start: 0, span: 6, fps: 30 })
  ok(bad.numbers.length === 0 && bad.entries.every((e) => e.n === -1), '非法时间点丢弃')
}

// ── select 表达式 ──
ok(buildSelectExpr([30, 75, 120]) === "select='eq(n,30)+eq(n,75)+eq(n,120)'", 'select 表达式拼装', buildSelectExpr([30, 75, 120]))
ok(buildSelectExpr([120, 30, 75, 30]) === "select='eq(n,30)+eq(n,75)+eq(n,120)'", 'select 去重升序')
ok(buildSelectExpr([]) === '' && buildSelectExpr(null) === '', '空帧号空表达式')

// ── 纯内存 resize（cover + 面积平均）──
{
  const src = Buffer.from([
    255, 0, 0, 0, 255, 0,
    0, 0, 255, 255, 255, 0,
  ])
  const same = resizeCover(src, 2, 2, 2, 2)
  ok(same === src, '同尺寸直接返回原缓冲')
  const one = resizeCover(src, 2, 2, 1, 1)
  ok(one.length === 3 && one[0] === 128 && one[1] === 128 && one[2] === 64, '2×2 → 1×1 面积平均', `[${one.join(',')}]`)
  const up = resizeCover(src, 2, 2, 4, 4)
  ok(up.length === 4 * 4 * 3, '放大兜底长度正确')
  const wide = Buffer.alloc(4 * 2 * 3)
  for (let x = 0; x < 4; x += 1) {
    for (let y = 0; y < 2; y += 1) {
      const i = (y * 4 + x) * 3
      wide[i] = x * 10; wide[i + 1] = y * 10; wide[i + 2] = 0
    }
  }
  const cover = resizeCover(wide, 4, 2, 2, 2)
  const col = [cover[0], cover[3]]
  ok(JSON.stringify(col) === '[10,20]', '4×2 → 2×2 cover 取中间两列', JSON.stringify(col))
}

const ffmpeg = ffmpegPath()
if (!ffmpeg) {
  passed += 1
  console.log('（跳过 ffmpeg 冒烟：没有 ffmpeg）')
} else {
  const tmpBase = path.join(ROOT, '..', '_work', '.tmp-tests')
  fs.mkdirSync(tmpBase, { recursive: true })
  const dir = fs.mkdtempSync(path.join(tmpBase, 'p49-seq-'))
  const sample = path.join(dir, 'testsrc2-6s.mp4')
  const shots = path.join(dir, 'shots')
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
  try {
    fs.mkdirSync(path.join(shots, 'video'), { recursive: true })
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:duration=6:rate=30',
      '-pix_fmt', 'yuv420p', sample,
    ], { timeout: 60000 })
    const source = { kind: 'file', file: sample }
    ok(close(await probeAvgFrameRate(ffmpeg, source), 30), 'probeAvgFrameRate 本地 30fps')

    const raw = await extractSequentialRaw({
      ffmpeg, source, start: 0, span: 6, times: [1, 2.5, 4], width: 320, height: 180,
    })
    ok(raw.ok, 'extractSequentialRaw 成功', raw.error ?? '')
    ok(raw.frames.length === 3 && raw.width === 320 && raw.height === 180, '一次 ffmpeg 吐 3 帧')
    ok(raw.frames.every((f) => f.length === 320 * 180 * 3), '每帧 raw rgb24 长度正确')
    ok(Buffer.compare(raw.frames[0], raw.frames[2]) !== 0, '不同时间点帧内容不同')
    ok(raw.frameFor(1) === raw.frames[0] && raw.frameFor(4) === raw.frames[2], 'frameFor 映射回原帧')

    const tooMany = await extractSequentialRaw({
      ffmpeg, source, start: 0, span: 6, times: Array.from({ length: 49 }, (_, i) => 0.1 + i * 0.1),
      width: 64, height: 36,
    })
    ok(!tooMany.ok && tooMany.code === 'SEQ_TOO_MANY_FRAMES', '>48 帧拒绝顺序路径', JSON.stringify(tooMany))
    const noTimes = await extractSequentialRaw({ ffmpeg, source, start: 0, span: 6, times: [], width: 64, height: 36 })
    ok(!noTimes.ok && noTimes.code === 'SEQ_NO_TIMES', '空时间点拒绝')
    const badSource = await extractSequentialRaw({
      ffmpeg, source: { kind: 'file', file: path.join(dir, 'missing.mp4') }, start: 0, span: 6,
      times: [1], width: 64, height: 36, timeoutMs: 20000,
    })
    ok(!badSource.ok, '坏源返回 ok:false（调用方回退）', JSON.stringify(badSource))

    const rects = [
      { index: 1, x: 0, y: 0, w: 320, h: 180, from: 0.5, to: 1.5, frameAt: 1 },
      { index: 2, x: 320, y: 0, w: 160, h: 90, from: 3.5, to: 4.5, frameAt: 4 },
    ]
    const board = await renderStoryboardSequential({
      source, width: 480, height: 180, rects, ffmpeg: ffmpeg, out: path.join(shots, 'video', 'seq-board.jpg'),
      root: shots, frameAt: (r) => r.frameAt, start: 0, span: 6, fps: 30,
    })
    ok(board.sequential === true && board.cells.length === 2, '顺序板真的走顺序路径')
    ok(board.cells[0].w === 319 && board.cells[1].w === 159, '顺序板格尺寸扣缝', JSON.stringify(board.cells))
    ok(fs.existsSync(board.out) && board.bytes > 1000, '顺序板 JPEG 落盘')

    const strip = await renderStripSequential({
      ffmpeg, source, start: 0, span: 6, times: [1, 2.5, 4],
      out: path.join(shots, 'video', 'seq-subs.jpg'), root: shots, fps: 30,
    })
    ok(strip.sequential === true && strip.width === 1280 && strip.rows === 3, '顺序字幕条 1280 宽 3 行')
    ok(strip.height > 0 && strip.height % 3 === 0, '字幕条高度 = 行高 × 行数', String(strip.height))
    ok(fs.existsSync(strip.out) && strip.bytes > 1000, '字幕条 JPEG 落盘')

    // ── 逐点 fallback / 跳过 ──
    const slow = []
    const fallback = await renderStoryboard({
      source: { kind: 'file', file: path.join(dir, 'missing-primary.mp4') },
      fallbackSources: [{ kind: 'file', file: sample, qn: 64 }],
      width: 64, height: 36, rects: [{ index: 1, x: 0, y: 0, w: 64, h: 36, from: 1, to: 2, frameAt: 1.5 }],
      ffmpeg: ffmpeg, out: path.join(shots, 'video', 'fallback.jpg'), root: shots,
      onSlow: (info) => slow.push(info),
    })
    ok(fallback.cells.length === 1 && fallback.skipped === 0, '主源失败后 fallback 成功')
    ok(slow.some((e) => e.kind === 'fallback' && e.qn === 64), 'onSlow 报 fallback qn', JSON.stringify(slow))
    ok(fs.existsSync(fallback.out), 'fallback 产物落盘')

    const slowSkip = []
    const skipped = await renderStoryboard({
      source: { kind: 'file', file: path.join(dir, 'missing-all.mp4') },
      width: 64, height: 36, rects: [{ index: 1, x: 0, y: 0, w: 64, h: 36, from: 1, to: 2, frameAt: 1.5 }],
      ffmpeg: ffmpeg, out: path.join(shots, 'video', 'skipped.jpg'), root: shots,
      onSlow: (info) => slowSkip.push(info),
    })
    ok(skipped.skipped === 1 && skipped.cells[0].skipped === true, '全失败时跳过该格')
    ok(slowSkip.some((e) => e.kind === 'skip'), 'onSlow 报 skipped', JSON.stringify(slowSkip))
    ok(fs.existsSync(skipped.out), '跳过格也出底色板')
  } finally {
    cleanup()
  }
}

console.log(`✅ test-bili-sequential: ${passed} 项断言通过`)
