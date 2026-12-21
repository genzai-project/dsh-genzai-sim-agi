/**
 * @file asr-sensevoice.mjs
 * @role SenseVoice ONNX 后端：常驻 `sherpa-onnx-offline-websocket-server`（默认）+ CLI 30s 切窗兜底。
 * @exports SENSEVOICE_PORT, SENSEVOICE_IDLE_MS, senseVoiceArgs, buildSenseVoicePayload,
 *          parseSenseVoiceReply, wavToFloat32, transcribeViaSocket, startSenseVoiceServer,
 *          getSharedSenseVoiceServer, stopSharedSenseVoiceServer, transcribeWavBuffer,
 *          transcribeWavFile, transcribeCli, transcribeCliChunked, probeDurationSec
 *
 * 协议（R1 实测，2026-12-05）：一条二进制消息 = int32 LE sampleRate + int32 LE byteLength + float32[] LE；
 * 服务端回一个 JSON：{ text, lang, emotion, event, timestamps, tokens }。**不要先发 JSON 文本握手**。
 * 只绑 127.0.0.1；隐藏窗口；空闲 10 分钟自动停（可由宿主再包一层）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { modelPath } from './models.mjs'

export const SENSEVOICE_PORT = 8766
export const SENSEVOICE_IDLE_MS = 10 * 60 * 1000
export const SENSEVOICE_SAMPLE_RATE = 16000
export const SENSEVOICE_CLI_MAX_SEC = 30

/** 常驻 server 的命令行参数（纯函数，测试用）。 */
export function senseVoiceArgs({ root, port = SENSEVOICE_PORT, threads = 4, model = '', tokens = '', logFile = '', language = 'zh' } = {}) {
  const m = model || modelPath('sensevoice-model', { root })
  const t = tokens || modelPath('sensevoice-tokens', { root })
  const log = logFile || path.join(String(root || ''), 'logs', 'sensevoice.log')
  const lang = ['auto', 'zh', 'en', 'ja', 'ko', 'yue'].includes(String(language)) ? String(language) : 'zh'
  return [
    `--port=${port}`,
    `--num-work-threads=${Math.max(1, Number(threads) || 4)}`,
    '--max-batch-size=1',
    `--sense-voice-model=${m}`,
    `--tokens=${t}`,
    `--sense-voice-language=${lang}`,
    `--log-file=${log}`,
  ]
}

/**
 * 一条二进制消息：int32 LE 采样率 + int32 LE 字节数 + float32 LE 样本。
 * @param {Float32Array|number[]} samples
 * @param {number} sampleRate
 * @returns {Buffer}
 */
export function buildSenseVoicePayload(samples, sampleRate = SENSEVOICE_SAMPLE_RATE) {
  const arr = samples instanceof Float32Array ? samples : Float32Array.from(samples || [])
  const bytes = arr.byteLength
  const header = Buffer.alloc(8)
  header.writeInt32LE(Math.round(Number(sampleRate) || SENSEVOICE_SAMPLE_RATE), 0)
  header.writeInt32LE(bytes, 4)
  const body = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
  return Buffer.concat([header, body])
}

/** 服务端 JSON → 统一结果；坏 JSON 返回 ok:false，不抛。 */
export function parseSenseVoiceReply(text) {
  let raw
  try {
    raw = typeof text === 'string' ? JSON.parse(text) : text
  } catch (error) {
    return { ok: false, code: 'ASR_BAD_REPLY', error: `返回不是 JSON：${String(text).slice(0, 160)}` }
  }
  if (!raw || typeof raw !== 'object') return { ok: false, code: 'ASR_BAD_REPLY', error: '返回不是对象' }
  const body = String(raw.text ?? '').replace(/<\|[^|]*\|>/g, '').trim()
  const timestamps = Array.isArray(raw.timestamps) ? raw.timestamps.map(Number).filter(Number.isFinite) : []
  const start = timestamps.length ? Math.max(0, timestamps[0]) : 0
  const end = timestamps.length ? Math.max(start, timestamps[timestamps.length - 1]) : 0
  return {
    ok: true,
    text: body,
    lang: String(raw.lang ?? '').replace(/[<>|]/g, ''),
    emotion: String(raw.emotion ?? '').replace(/[<>|]/g, ''),
    event: String(raw.event ?? '').replace(/[<>|]/g, ''),
    timestamps,
    segments: body ? [{ start, end, text: body }] : [],
  }
}

/** WAV（PCM16）→ {sampleRate, samples:Float32Array}；不是 PCM16 抛 ASR_BAD_WAV。 */
export function wavToFloat32(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw Object.assign(new Error('不是 WAV 文件'), { code: 'ASR_BAD_WAV' })
  }
  let offset = 12
  let fmt = null
  let data = null
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      data = { start: body, size: Math.min(size, buf.length - body) }
    }
    offset = body + size + (size % 2)
  }
  if (!fmt || !data) throw Object.assign(new Error('WAV 缺 fmt/data 块'), { code: 'ASR_BAD_WAV' })
  if (fmt.format !== 1 || fmt.bits !== 16) {
    throw Object.assign(new Error(`只支持 PCM16 WAV（收到 format=${fmt.format} bits=${fmt.bits}）`), { code: 'ASR_BAD_WAV' })
  }
  const frames = Math.floor(data.size / (2 * fmt.channels))
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i += 1) {
    let sum = 0
    for (let c = 0; c < fmt.channels; c += 1) sum += buf.readInt16LE(data.start + (i * fmt.channels + c) * 2)
    samples[i] = sum / fmt.channels / 32768
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples }
}

function withTimeout(promise, timeoutMs, onTimeout) {
  if (!(timeoutMs > 0)) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { onTimeout?.() } catch {}; reject(Object.assign(new Error(`ASR 超时（${timeoutMs}ms）`), { code: 'ASR_TIMEOUT' })) }, timeoutMs)
    promise.then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
  })
}

/**
 * 发一条二进制消息收一个 JSON。
 * @param {Buffer} payload
 * @param {{url?:string, WebSocketImpl?:Function, timeoutMs?:number, now?:Function}} opts
 */
export function transcribeViaSocket(payload, {
  url = `ws://127.0.0.1:${SENSEVOICE_PORT}`,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 60000,
  now = Date.now,
} = {}) {
  const t0 = now()
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== 'function') {
      reject(Object.assign(new Error('当前 Node 没有 WebSocket'), { code: 'ASR_NO_WEBSOCKET' }))
      return
    }
    let settled = false
    let ws
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); try { ws?.close?.() } catch {}; fn(value) }
    const timer = setTimeout(() => finish(reject, Object.assign(new Error(`ASR 超时（${timeoutMs}ms）`), { code: 'ASR_TIMEOUT' })), timeoutMs)
    try {
      ws = new WebSocketImpl(url)
      ws.binaryType = 'arraybuffer'
      ws.onopen = () => { try { ws.send(payload) } catch (error) { finish(reject, Object.assign(error, { code: 'ASR_SEND_FAILED' })) } }
      ws.onmessage = (event) => {
        const text = typeof event?.data === 'string' ? event.data : Buffer.from(event?.data ?? '').toString('utf8')
        const parsed = parseSenseVoiceReply(text)
        if (parsed.ok) finish(resolve, { ...parsed, ms: now() - t0 })
        else finish(reject, Object.assign(new Error(parsed.error), { code: parsed.code }))
      }
      ws.onerror = (event) => finish(reject, Object.assign(new Error(String(event?.message || 'WebSocket 错误')), { code: 'ASR_WS_ERROR' }))
      ws.onclose = () => { if (!settled) finish(reject, Object.assign(new Error('连接被关闭（没有回包）'), { code: 'ASR_WS_CLOSED' })) }
    } catch (error) {
      finish(reject, Object.assign(error, { code: 'ASR_WS_OPEN_FAILED' }))
    }
  })
}

/** 端口探活（纯 TCP 连接；不依赖 HTTP）。 */
export function waitForPort(port, { host = '127.0.0.1', timeoutMs = 15000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  return new Promise((resolve) => {
    const tick = () => {
      const socket = net.connect({ port, host })
      let done = false
      socket.once('connect', () => { done = true; socket.destroy(); resolve(true) })
      socket.once('error', () => {
        if (done) return
        socket.destroy()
        if (Date.now() >= deadline) resolve(false)
        else setTimeout(tick, intervalMs)
      })
    }
    tick()
  })
}

/**
 * 启动常驻 SenseVoice server（隐藏窗口、只绑回环）。
 * 测试可注入 spawnImpl / waitForPortImpl / timers。
 * @returns {Promise<{ok:boolean, port:number, pid:number|null, error?:string,
 *                    touch:Function, stop:Function, status:Function, transcribe:Function}>}
 */
export async function startSenseVoiceServer({
  root = process.env.GENZAI_VIDEO_ROOT || '<本机路径>',
  port = SENSEVOICE_PORT,
  threads = 4,
  idleMs = SENSEVOICE_IDLE_MS,
  language = 'zh',
  exe = '',
  args = null,
  spawnImpl = spawn,
  waitForPortImpl = waitForPort,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
  onLog = null,
} = {}) {
  const bin = exe || path.join(String(root), 'bin', 'sherpa-onnx', 'sherpa-onnx-offline-websocket-server.exe')
  if (!fs.existsSync(bin)) {
    return { ok: false, port, pid: null, error: `找不到 ${bin}`, touch() {}, stop() {}, status() { return { running: false } }, transcribe: async () => ({ ok: false, code: 'ASR_UNAVAILABLE', error: 'server 未安装' }) }
  }
  let child = null
  let stopped = false
  let lastUsed = now()
  let idleTimer = null
  let queue = Promise.resolve()
  const logFile = path.join(String(root), 'logs', 'sensevoice.log')
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }) } catch {}

  const armIdle = () => {
    if (!(idleMs > 0)) return
    if (idleTimer) clearTimer(idleTimer)
    idleTimer = setTimer(() => { try { stop() } catch {} }, idleMs)
    idleTimer?.unref?.()
  }
  const touch = () => { lastUsed = now(); armIdle() }
  const status = () => ({ running: Boolean(child && !stopped), port, pid: child?.pid ?? null, lastUsed, idleMs })
  const stop = () => {
    stopped = true
    if (idleTimer) { try { clearTimer(idleTimer) } catch {}; idleTimer = null }
    try { child?.kill?.() } catch {}
    child = null
  }

  const launch = () => {
    const argv = args || senseVoiceArgs({ root, port, threads, logFile, language })
    try {
      child = spawnImpl(bin, argv, { windowsHide: true, stdio: 'ignore', detached: false })
      child?.on?.('exit', () => { if (!stopped) onLog?.(`sensevoice server exited pid=${child?.pid ?? '?'}`) })
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
    return { ok: true }
  }
  const launched = launch()
  if (!launched.ok) return { ok: false, port, pid: null, error: launched.error, touch, stop, status, transcribe: async () => ({ ok: false, code: 'ASR_UNAVAILABLE', error: launched.error }) }
  const ready = await waitForPortImpl(port, { timeoutMs: 20000 })
  if (!ready) {
    stop()
    return {
      ok: false, port, pid: null, error: `server 端口 ${port} 未就绪`, touch, stop, status,
      transcribe: async () => ({ ok: false, code: 'ASR_UNAVAILABLE', error: 'server 未就绪' }),
    }
  }

  armIdle()
  const transcribe = async (samples, sampleRate = SENSEVOICE_SAMPLE_RATE) => {
    const payload = Buffer.isBuffer(samples) ? samples : buildSenseVoicePayload(samples, sampleRate)
    const run = async () => {
      if (stopped) launch() // 空闲停掉后下次调用再拉起（懒启动）
      touch()
      try {
        const r = await transcribeViaSocket(payload, { url: `ws://127.0.0.1:${port}`, now })
        touch()
        return r
      } catch (error) {
        return { ok: false, code: error?.code || 'ASR_LOCAL_FAILED', error: String(error?.message || error) }
      }
    }
    queue = queue.then(run, run)
    return queue
  }
  return { ok: true, port, pid: child?.pid ?? null, touch, stop, status, transcribe }
}

let shared = null
let sharedLanguage = ''
/** 进程内共享一个 server（宿主/CLI 懒启动）。语言变了要重启（server 的语种是启动参数）。 */
export async function getSharedSenseVoiceServer(opts = {}) {
  const language = String(opts.language || 'zh')
  if (shared?.ok && sharedLanguage === language) return shared
  if (shared?.ok && sharedLanguage !== language) {
    try { shared.stop?.() } catch {}
    shared = null
  }
  shared = await startSenseVoiceServer({ ...opts, language })
  sharedLanguage = language
  return shared
}

export function stopSharedSenseVoiceServer() {
  try { shared?.stop?.() } catch {}
  shared = null
  sharedLanguage = ''
}

/** 直接把 WAV Buffer 送常驻 server。 */
export async function transcribeWavBuffer(buffer, { server, sampleRate, timeoutMs = 60000 } = {}) {
  const handle = server || await getSharedSenseVoiceServer()
  if (!handle?.ok) return { ok: false, code: 'ASR_UNAVAILABLE', error: handle?.error || 'SenseVoice server 不可用' }
  let audio
  try {
    audio = wavToFloat32(buffer)
  } catch (error) {
    return { ok: false, code: error?.code || 'ASR_BAD_WAV', error: String(error?.message || error) }
  }
  const rate = sampleRate || audio.sampleRate
  if (rate !== SENSEVOICE_SAMPLE_RATE) {
    return { ok: false, code: 'ASR_BAD_SAMPLE_RATE', error: `需要 16k 单声道 WAV（收到 ${audio.sampleRate}Hz/${audio.channels}ch）` }
  }
  return handle.transcribe(audio.samples, rate)
}

export async function transcribeWavFile(wavPath, opts = {}) {
  let buf
  try { buf = fs.readFileSync(wavPath) } catch (error) { return { ok: false, code: 'ASR_FILE_MISSING', error: String(error?.message || error) } }
  return transcribeWavBuffer(buf, opts)
}

function cliExe(root) { return path.join(String(root), 'bin', 'sherpa-onnx', 'sherpa-onnx-offline.exe') }
function cliTokens(root) { return modelPath('sensevoice-tokens', { root }) }
function cliModel(root) { return modelPath('sensevoice-model', { root }) }

/** CLI 单次（≤30s）；长音频请用 transcribeCliChunked。 */
export function transcribeCli(wavPath, { root = process.env.GENZAI_VIDEO_ROOT || '<本机路径>', threads = 6, spawnSyncImpl = spawnSync, timeoutMs = 300000 } = {}) {
  const exe = cliExe(root)
  if (!fs.existsSync(exe)) return { ok: false, code: 'ASR_UNAVAILABLE', error: `找不到 ${exe}` }
  const t0 = Date.now()
  const r = spawnSyncImpl(exe, [
    `--sense-voice-model=${cliModel(root)}`,
    `--tokens=${cliTokens(root)}`,
    '--sense-voice-language=zh',
    `--num-threads=${threads}`,
    wavPath,
  ], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  if (r?.status !== 0) return { ok: false, code: 'ASR_CLI_FAILED', error: String(r?.stderr || r?.error || '').slice(-400) }
  let parsed = null
  for (const line of String(r.stdout || '').split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try { const j = JSON.parse(t); if (typeof j.text === 'string') parsed = j } catch {}
  }
  if (!parsed) return { ok: false, code: 'ASR_BAD_REPLY', error: 'CLI 没有输出 JSON' }
  return { ...parseSenseVoiceReply(parsed), provider: 'sensevoice-cli', ms: Date.now() - t0 }
}

/** ffmpeg -i 里解析时长（秒）；失败返回 0。 */
export function probeDurationSec(ffmpeg, file, { spawnSyncImpl = spawnSync } = {}) {
  const r = spawnSyncImpl(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r?.stderr || ''))
  if (!m) return 0
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/**
 * CLI 30s 切窗兜底：切到临时目录逐段识别，拼文本、时间轴按段起点回填。
 * @returns {{ok:boolean, text:string, segments:Array<{start,end,text}>, provider:'sensevoice-cli', ms:number, chunks:number, error?:string}}
 */
export function transcribeCliChunked(wavPath, {
  root = process.env.GENZAI_VIDEO_ROOT || '<本机路径>',
  ffmpeg = '<本机路径>',
  windowSec = SENSEVOICE_CLI_MAX_SEC,
  workDir = '',
  spawnSyncImpl = spawnSync,
} = {}) {
  const t0 = Date.now()
  const dur = probeDurationSec(ffmpeg, wavPath, { spawnSyncImpl })
  if (!(dur > 0)) return { ok: false, code: 'ASR_PROBE_FAILED', error: '读不出音频时长' }
  const win = Math.max(5, Math.min(30, Number(windowSec) || SENSEVOICE_CLI_MAX_SEC))
  if (dur <= win + 0.01) {
    const one = transcribeCli(wavPath, { root, spawnSyncImpl })
    return { ...one, chunks: 1, text: one.text || '', segments: one.segments || [] }
  }
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-sensevoice-'))
  const ownDir = !workDir
  const segments = []
  const texts = []
  let chunks = 0
  try {
    for (let start = 0; start < dur; start += win) {
      const len = Math.min(win, dur - start)
      const chunk = path.join(dir, `chunk-${start}.wav`)
      const r = spawnSyncImpl(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-t', String(len), '-i', wavPath, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', chunk], { windowsHide: true, timeout: 60000 })
      if (r?.status !== 0) return { ok: false, code: 'ASR_CHUNK_FAILED', error: `切窗失败 @${start}s` }
      const one = transcribeCli(chunk, { root, spawnSyncImpl })
      if (!one.ok) return one
      chunks += 1
      if (one.text) {
        texts.push(one.text)
        segments.push({ start, end: start + len, text: one.text })
      }
    }
    return { ok: true, text: texts.join(''), segments, provider: 'sensevoice-cli', ms: Date.now() - t0, chunks }
  } finally {
    if (ownDir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
  }
}
