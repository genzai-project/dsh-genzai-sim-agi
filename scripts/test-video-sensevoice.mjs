// P53-R2：SenseVoice 常驻 server 协议与预算（离线 mock；不依赖真实模型/端口）。
// 钉：二进制协议 header、回包解析、超时、隐藏窗口/回环/日志参数、空闲停、CLI 时长解析。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SENSEVOICE_PORT, SENSEVOICE_IDLE_MS, senseVoiceArgs, buildSenseVoicePayload,
  parseSenseVoiceReply, wavToFloat32, transcribeViaSocket, startSenseVoiceServer, probeDurationSec,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-sensevoice.mjs'

let passed = 0
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1) }
  passed += 1
}

// 1) 协议：int32 LE 采样率 + int32 LE 字节数 + float32[]
const samples = new Float32Array([0, 0.5, -0.5, 1])
const payload = buildSenseVoicePayload(samples, 16000)
ok(payload.length === 8 + 16, 'payload 长度 = 8 + 4×样本数')
ok(payload.readInt32LE(0) === 16000, 'sampleRate 小端 int32')
ok(payload.readInt32LE(4) === 16, 'byteLength 小端 int32')
ok(Math.abs(payload.readFloatLE(12) - 0.5) < 1e-6, '样本 float32 小端')
ok(SENSEVOICE_PORT === 8766 && SENSEVOICE_IDLE_MS === 600000, '默认端口/空闲 10 分钟')

// 2) 回包解析
const parsed = parseSenseVoiceReply(JSON.stringify({
  lang: '<|zh|>', emotion: '<|HAPPY|>', event: '<|BGM|>', text: '做梦就是空闲时翻回原文',
  timestamps: [0.48, 1.2, 3.84],
}))
ok(parsed.ok && parsed.text === '做梦就是空闲时翻回原文', '解析 text')
ok(parsed.lang === 'zh' && parsed.event === 'BGM', '去掉 <| |> 标记')
ok(parsed.segments[0].start === 0.48 && parsed.segments[0].end === 3.84, '时间戳 → segment')
ok(parseSenseVoiceReply('not json').ok === false, '坏 JSON → ok:false')

// 3) WAV 解析（16k 单声道 PCM16）
function makeWav(seconds = 0.1, rate = 16000) {
  const n = Math.round(seconds * rate)
  const body = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i += 1) body.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 8000), i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + body.length, 4); header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii'); header.writeUInt32LE(body.length, 40)
  return Buffer.concat([header, body])
}
const wav = makeWav()
const audio = wavToFloat32(wav)
ok(audio.sampleRate === 16000 && audio.channels === 1, 'WAV 采样率/声道')
ok(audio.samples.length === 1600, 'WAV 样本数')
let badWavCode = ''
try { wavToFloat32(Buffer.alloc(10)) } catch (error) { badWavCode = error.code || '' }
ok(badWavCode === 'ASR_BAD_WAV', '坏 WAV 报 ASR_BAD_WAV')

// 4) mock WebSocket：发送后回一句 JSON（4s 预算断言 <1s）
class FakeWS {
  constructor(url) { this.url = url; queueMicrotask(() => this.onopen?.()) }
  send(buf) {
    FakeWS.lastPayload = buf
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ lang: '<|zh|>', emotion: '<|HAPPY|>', event: '<|BGM|>', text: '你好世界', timestamps: [0.5, 1.0] }) }))
  }
  close() { this.closed = true }
}
const t0 = Date.now()
const viaWs = await transcribeViaSocket(payload, { WebSocketImpl: FakeWS, url: 'ws://127.0.0.1:8766' })
ok(viaWs.ok && viaWs.text === '你好世界', 'mock WS 回包')
ok(FakeWS.lastPayload.readInt32LE(0) === 16000 && FakeWS.lastPayload.readInt32LE(4) === 16, 'mock WS 收到协议 payload')
ok(Date.now() - t0 < 1000, '4s 预算：mock 往返 <1s')

class SilentWS {
  constructor() { queueMicrotask(() => this.onopen?.()) }
  send() {}
  close() {}
}
const timeout = await transcribeViaSocket(payload, { WebSocketImpl: SilentWS, timeoutMs: 120 }).then(() => null, (e) => e)
ok(timeout && timeout.code === 'ASR_TIMEOUT', '无回包 → ASR_TIMEOUT')

// 5) 启动参数/空闲停（mock spawn）
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-sensevoice-'))
assert.ok(root.startsWith(path.join(os.tmpdir(), 'genzai-video-sensevoice-')))
try {
  const binDir = path.join(root, 'bin', 'sherpa-onnx')
  fs.mkdirSync(binDir, { recursive: true })
  const exe = path.join(binDir, 'sherpa-onnx-offline-websocket-server.exe')
  fs.writeFileSync(exe, 'stub')
  const argsPure = senseVoiceArgs({ root, port: 9001, threads: 2 })
  ok(argsPure.includes('--port=9001') && argsPure.some((a) => a.startsWith('--log-file=')), 'server 参数含端口/日志')
  ok(argsPure.some((a) => a.includes('--sense-voice-model=')), 'server 参数含模型')
  let killed = false
  let recorded = null
  let idleFn = null
  const child = { pid: 777, kill() { killed = true }, on() {} }
  const handle = await startSenseVoiceServer({
    root, port: 9001, idleMs: 600000,
    spawnImpl: (bin, argv, opts) => { recorded = { bin, argv, opts }; return child },
    waitForPortImpl: async () => true,
    setTimer: (fn, ms) => { idleFn = fn; return { unref() {} } },
    clearTimer: () => {},
  })
  ok(handle.ok === true && handle.pid === 777, 'server 启动（mock）')
  ok(recorded.bin.endsWith('sherpa-onnx-offline-websocket-server.exe'), '启动的是 ws server')
  ok(recorded.opts.windowsHide === true && recorded.opts.stdio === 'ignore', '隐藏窗口/无 stdio')
  ok(recorded.argv.includes('--port=9001'), '端口透传')
  ok(typeof idleFn === 'function', '注册空闲定时器')
  idleFn()
  ok(killed === true, '空闲 10 分钟自动停')
  ok(handle.status().running === false, 'stop 后 running=false')
  const missing = await startSenseVoiceServer({ root: path.join(root, 'nope') })
  ok(missing.ok === false && /找不到/.test(missing.error || ''), '缺可执行文件 → 可读错误')
} finally {
  console.log(`将删除：${root}`)
  fs.rmSync(root, { recursive: true, force: true })
}

// 6) CLI 时长解析（mock spawnSync，不真跑 ffmpeg）
const duration = probeDurationSec('ffmpeg', 'x.wav', {
  spawnSyncImpl: () => ({ stderr: '  Duration: 00:01:10.25, start: 0.000000, bitrate: 1 kb/s' }),
})
ok(duration === 70.25, 'CLI 时长解析 70.25s')

console.log(`✅ test-video-sensevoice 通过（${passed} 断言）`)
