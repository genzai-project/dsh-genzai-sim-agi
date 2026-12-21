/**
 * @file video/asr-stream.mjs
 * @role P54-R11 流式听写：sherpa-onnx online websocket server（CPU、0 显存）+ Node 全局 WebSocket。
 * @exports STREAM_PORT, STREAM_MODEL, STREAM_SAMPLE_RATE, STREAM_CHUNK_SEC, STREAM_IDLE_MS,
 *          streamPaths, streamModelStatus, streamServerArgs, parseStreamReply, formatPartialLine,
 *          createPartialThrottle, startStreamServer, getSharedStreamServer, stopSharedStreamServer,
 *          transcribeStream
 * @note 只绑 127.0.0.1；默认 60 秒无请求杀服务；`--stream` 才用，默认仍 SenseVoice。
 *       协议：连上后发 16k/mono/PCM16 二进制块（默认 0.5s），发完再发文本 `Done`；
 *       服务端每解出一句回一个 JSON `{text,is_final,...}`。没有回包/没有文字按 `ASR_STREAM_EMPTY`。
 *       不申请 GPU 租约（provider=cpu）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { videoRoot } from './models.mjs';
import { waitForPort, wavToFloat32 } from './asr-sensevoice.mjs';

export const STREAM_PORT = 6011;
export const STREAM_MODEL = 'sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23';
export const STREAM_SAMPLE_RATE = 16000;
export const STREAM_CHUNK_SEC = 0.5;
export const STREAM_IDLE_MS = 60000;
export const STREAM_TIMEOUT_MS = 120000;

const FILES = Object.freeze({
  tokens: ['tokens.txt'],
  encoder: ['encoder-epoch-99-avg-1.int8.onnx', 'encoder-epoch-99-avg-1.onnx'],
  decoder: ['decoder-epoch-99-avg-1.int8.onnx', 'decoder-epoch-99-avg-1.onnx'],
  joiner: ['joiner-epoch-99-avg-1.int8.onnx', 'joiner-epoch-99-avg-1.onnx'],
});

function existsFile(file) {
  try { return fs.statSync(String(file)).isFile(); } catch { return false; }
}

function firstExisting(dir, names) {
  for (const name of names) {
    const file = path.join(dir, name);
    if (existsFile(file)) return { file, name };
  }
  return { file: '', name: '' };
}

/** 流式模型/二进制路径（每次重算；GENZAI_VIDEO_ROOT 可覆盖）。 */
export function streamPaths({ root = '', port = STREAM_PORT } = {}) {
  const base = path.resolve(String(root || videoRoot()));
  const dir = path.join(base, 'models', 'streaming');
  const tokens = firstExisting(dir, FILES.tokens);
  const encoder = firstExisting(dir, FILES.encoder);
  const decoder = firstExisting(dir, FILES.decoder);
  const joiner = firstExisting(dir, FILES.joiner);
  return {
    root: base,
    dir,
    exe: path.join(base, 'bin', 'sherpa-onnx', 'sherpa-onnx-online-websocket-server.exe'),
    vad: path.join(dir, 'silero_vad_v5.onnx'),
    logFile: path.join(base, 'logs', 'streaming.log'),
    port: Math.max(1024, Number(port) || STREAM_PORT),
    tokens: tokens.file,
    encoder: encoder.file,
    decoder: decoder.file,
    joiner: joiner.file,
    files: { tokens: tokens.name, encoder: encoder.name, decoder: decoder.name, joiner: joiner.name },
  };
}

/**
 * 只读状态：模型/二进制是否齐（不 spawn、不联网）。
 * @returns {{installed:boolean,ready:boolean,model:string,dir:string,missing:string[],files:object}}
 */
export function streamModelStatus({ root = '' } = {}) {
  const p = streamPaths({ root });
  const missing = [
    existsFile(p.exe) ? '' : 'server.exe',
    p.tokens ? '' : 'tokens.txt',
    p.encoder ? '' : 'encoder.onnx',
    p.decoder ? '' : 'decoder.onnx',
    p.joiner ? '' : 'joiner.onnx',
    existsFile(p.vad) ? '' : 'silero_vad_v5.onnx',
  ].filter(Boolean);
  return {
    installed: missing.length === 0,
    ready: missing.length === 0,
    model: STREAM_MODEL,
    dir: p.dir,
    missing,
    files: p.files,
  };
}

/** server 参数（纯函数；测试断言隐藏窗口/回环/文件路径）。 */
export function streamServerArgs({ root = '', port = STREAM_PORT } = {}) {
  const p = streamPaths({ root, port });
  return [
    `--port=${p.port}`,
    '--num-work-threads=2',
    '--max-batch-size=1',
    `--tokens=${p.tokens}`,
    `--encoder=${p.encoder}`,
    `--decoder=${p.decoder}`,
    `--joiner=${p.joiner}`,
    '--provider=cpu',
    `--log-file=${p.logFile}`,
  ];
}

/** 服务端 JSON → `{ok,text,isFinal,tokens,timestamps}`；坏 JSON 返回 ok:false。 */
export function parseStreamReply(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch {
      return { ok: false, code: 'ASR_STREAM_PARSE', error: `回包不是 JSON：${String(raw).slice(0, 160)}`, text: '', isFinal: false };
    }
  }
  if (!data || typeof data !== 'object') return { ok: false, code: 'ASR_STREAM_PARSE', error: '回包不是对象', text: '', isFinal: false };
  return {
    ok: true,
    text: String(data.text ?? '').replace(/<\|[^|]*\|>/g, '').trim(),
    isFinal: data.is_final === true || data.isFinal === true,
    tokens: Array.isArray(data.tokens) ? data.tokens : [],
    timestamps: Array.isArray(data.timestamps) ? data.timestamps.map(Number).filter(Number.isFinite) : [],
  };
}

function clock(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** `PARTIAL: [mm:ss] 当前句`（≤120 字，避免刷屏/撑爆页面）。 */
export function formatPartialLine(timeSec, text) {
  const value = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return `PARTIAL: [${clock(timeSec)}] ${value}`;
}

/**
 * 节流：同一秒最多 maxPerSec 行（默认 12）。返回 false 表示这一行该丢。
 * @param {{maxPerSec?:number, now?:Function}} [opts]
 */
export function createPartialThrottle({ maxPerSec = 12, now = Date.now } = {}) {
  const limit = Math.max(1, Math.min(60, Math.floor(Number(maxPerSec) || 12)));
  let windowStart = -1;
  let count = 0;
  return function allow() {
    const t = now();
    if (windowStart < 0 || t - windowStart >= 1000) { windowStart = t; count = 0; }
    if (count >= limit) return false;
    count += 1;
    return true;
  };
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error: String(error ?? '').slice(0, 400), hint, ...extra };
}

/**
 * 启动流式 server（隐藏窗口、只绑回环、空闲 60s 自动停）。
 * @returns {Promise<object>} 同 SenseVoice handle：{ok,port,pid,touch,stop,status,transcribe}
 */
export async function startStreamServer({
  root = '', port = STREAM_PORT, idleMs = STREAM_IDLE_MS,
  exe = '', args = null, spawnImpl = spawn, waitForPortImpl = waitForPort,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
} = {}) {
  const p = streamPaths({ root, port });
  const bin = exe || p.exe;
  if (!existsFile(bin)) {
    return { ok: false, port: p.port, pid: null, error: `找不到 ${bin}`, touch() {}, stop() {}, status() { return { running: false }; }, transcribe: async () => fail('ASR_STREAM_START', '流式 server 未安装') };
  }
  const status = streamModelStatus({ root });
  if (!status.installed) {
    return { ok: false, port: p.port, pid: null, error: `流式模型不完整：${status.missing.join(' / ')}`, touch() {}, stop() {}, status() { return { running: false }; }, transcribe: async () => fail('ASR_STREAM_MODEL', `流式模型不完整：${status.missing.join(' / ')}`, '运行 install-video-env.mjs --streaming') };
  }
  let child = null;
  let stopped = false;
  let idleTimer = null;
  let queue = Promise.resolve();
  try { fs.mkdirSync(path.dirname(p.logFile), { recursive: true }); } catch {}
  const armIdle = () => {
    if (!(idleMs > 0)) return;
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = setTimer(() => { try { stop(); } catch {} }, idleMs);
    idleTimer?.unref?.();
  };
  const touch = () => armIdle();
  const stop = () => {
    stopped = true;
    if (idleTimer) { try { clearTimer(idleTimer); } catch {}; idleTimer = null; }
    try { child?.kill?.(); } catch {}
    child = null;
  };
  const launch = () => {
    const argv = args || streamServerArgs({ root, port });
    try {
      child = spawnImpl(bin, argv, { windowsHide: true, stdio: 'ignore', detached: false });
      child?.on?.('exit', () => { if (!stopped) { /* 下次懒启动 */ } });
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
    return { ok: true };
  };
  const launched = launch();
  if (!launched.ok) return { ok: false, port: p.port, pid: null, error: launched.error, touch, stop, status, transcribe: async () => fail('ASR_STREAM_START', launched.error) };
  const ready = await waitForPortImpl(p.port, { timeoutMs: 20000 });
  if (!ready) {
    stop();
    return { ok: false, port: p.port, pid: null, error: `流式 server 端口 ${p.port} 未就绪`, touch, stop, status, transcribe: async () => fail('ASR_STREAM_START', `流式 server 端口 ${p.port} 未就绪`, '看 logs/streaming.log') };
  }
  armIdle();
  const transcribe = async (input) => {
    const run = async () => {
      if (stopped) launch();
      touch();
      try {
        return await transcribeStream({ ...input, server: { port: p.port }, root, WebSocketImpl: input?.WebSocketImpl });
      } finally { touch(); }
    };
    queue = queue.then(run, run);
    return queue;
  };
  return { ok: true, port: p.port, pid: child?.pid ?? null, touch, stop, status: () => ({ running: Boolean(child && !stopped), port: p.port, pid: child?.pid ?? null }), transcribe };
}

let shared = null;
export async function getSharedStreamServer(opts = {}) {
  if (shared?.ok) return shared;
  shared = await startStreamServer(opts);
  return shared;
}

export function stopSharedStreamServer() {
  try { shared?.stop?.(); } catch {}
  shared = null;
}

/**
 * 把 16k/mono/PCM16 wav 通过 WebSocket 流给 server。
 * @param {object} opts
 * @param {string} [opts.wavPath]
 * @param {Buffer} [opts.buffer] 直接给 wav 字节
 * @param {object} [opts.server] 已启动的 handle（不给则共享/懒启动）
 * @param {Function} [opts.onPartial] 收到新句时回调 `{text,timeSec,atMs}`
 * @param {number} [opts.maxPerSec=12] PARTIAL 节流上限
 * @returns {Promise<{ok:true,text,segments,partials,ms,provider,model}|{ok:false,code,error,hint}>}
 */
export async function transcribeStream({
  wavPath = '', buffer = null, root = '', server = null, WebSocketImpl = globalThis.WebSocket,
  timeoutMs = STREAM_TIMEOUT_MS, chunkSec = STREAM_CHUNK_SEC, chunkDelayMs = 0,
  onPartial = null, maxPerSec = 12, now = Date.now, port = STREAM_PORT,
} = {}) {
  const started = now();
  const status = streamModelStatus({ root });
  if (!status.installed) {
    return fail('ASR_STREAM_MODEL', `流式模型不完整：${status.missing.join(' / ')}`, '运行 node plugins/dsh-genzai-sim-agi/scripts/install-video-env.mjs --streaming');
  }
  let handle = server;
  if (!handle) {
    try { handle = await getSharedStreamServer({ root, port }); } catch (error) { return fail('ASR_STREAM_START', String(error?.message || error)); }
  }
  if (!handle?.ok) return fail(String(handle?.code || 'ASR_STREAM_START'), String(handle?.error || '流式 server 不可用'), '看 logs/streaming.log');
  if (typeof WebSocketImpl !== 'function') return fail('ASR_STREAM_WS', '当前 Node 没有全局 WebSocket', '需要 Node 22+');
  let wavBuffer = buffer;
  if (!wavBuffer) {
    try { wavBuffer = fs.readFileSync(String(wavPath)); } catch (error) { return fail('ASR_STREAM_WS', `读 WAV 失败：${String(error?.message || error)}`, '先抽 16k 单声道 wav'); }
  }
  let audio;
  try { audio = wavToFloat32(wavBuffer); } catch (error) { return fail('ASR_STREAM_WS', String(error?.message || error), '音频要是 16k 单声道 PCM16 WAV'); }
  if (audio.sampleRate !== STREAM_SAMPLE_RATE) return fail('ASR_STREAM_WS', `需要 16k 单声道 WAV（收到 ${audio.sampleRate}Hz/${audio.channels}ch）`, '先用 audio.extractWav 抽音频');
  // sherpa online server 收 float32 LE（官方 python client 发 samples_float32.tobytes()）。
  const pcm = Buffer.alloc(audio.samples.length * 4);
  for (let i = 0; i < audio.samples.length; i += 1) {
    pcm.writeFloatLE(audio.samples[i], i * 4);
  }
  const durationSec = audio.samples.length / audio.sampleRate;
  const chunkBytes = Math.max(640, Math.round(STREAM_SAMPLE_RATE * Math.max(0.2, Math.min(2, Number(chunkSec) || STREAM_CHUNK_SEC)) * 4));
  const wsUrl = `ws://127.0.0.1:${Number(handle.port) || Number(port) || STREAM_PORT}`;
  const throttle = createPartialThrottle({ maxPerSec, now });
  const partials = [];
  let latest = '';
  let finalSeen = false;
  const result = await new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close?.(); } catch {}
      resolve(value);
    };
    timer = setTimeout(() => finish(fail('ASR_STREAM_TIMEOUT', `流式识别 ${Math.round(timeoutMs / 1000)} 秒没完成`, '看 logs/streaming.log；30s 片段先试')), Math.max(5000, Number(timeoutMs) || STREAM_TIMEOUT_MS));
    try {
      ws = new WebSocketImpl(wsUrl);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        let offset = 0;
        const sendNext = () => {
          if (settled) return;
          if (offset >= pcm.length) {
            try { ws.send('Done'); } catch (error) { finish(fail('ASR_STREAM_WS', String(error?.message || error))); }
            return;
          }
          const end = Math.min(pcm.length, offset + chunkBytes);
          try { ws.send(pcm.subarray(offset, end)); } catch (error) { finish(fail('ASR_STREAM_WS', String(error?.message || error))); return; }
          offset = end;
          if (chunkDelayMs > 0) setTimeout(sendNext, chunkDelayMs);
          else sendNext();
        };
        sendNext();
      };
      ws.onmessage = (event) => {
        const text = typeof event?.data === 'string' ? event.data : Buffer.from(event?.data ?? '').toString('utf8');
        // 服务端在全部音频处理完后发纯文本 `Done!`（不是 JSON），此时以最新结果收尾。
        if (String(text).trim() === 'Done!') {
          if (latest) finish({ ok: true, text: latest, partials });
          else finish(fail('ASR_STREAM_EMPTY', '流式识别没有返回文字', '换一段有人声/歌声的音频；或先确认模型已装'));
          return;
        }
        const parsed = parseStreamReply(text);
        if (!parsed.ok) return;
        if (parsed.text && parsed.text !== latest) {
          latest = parsed.text;
          const timeSec = Math.min(durationSec, Math.max(0, (now() - started) / 1000));
          if (throttle()) {
            const item = { text: latest, timeSec: Number(timeSec.toFixed(2)), atMs: now() - started };
            partials.push(item);
            try { onPartial?.(item); } catch {}
          }
        }
        if (parsed.isFinal) {
          finalSeen = true;
          finish({ ok: true, text: parsed.text || latest, partials });
        }
      };
      ws.onerror = () => { if (!finalSeen) finish(fail('ASR_STREAM_WS', 'WebSocket 错误', '看 logs/streaming.log')); };
      ws.onclose = () => {
        // 服务端把 Done 处理完后可能直接关连接；有文字就按完成收。
        if (latest) finish({ ok: true, text: latest, partials });
        else finish(fail('ASR_STREAM_EMPTY', '流式识别没有返回文字', '换一段有人声/歌声的音频；或先确认模型已装'));
      };
    } catch (error) {
      finish(fail('ASR_STREAM_WS', String(error?.message || error), '检查 127.0.0.1:6011 是否被占用'));
    }
  });
  if (!result.ok) return result;
  const text = String(result.text || '').trim();
  if (!text) return fail('ASR_STREAM_EMPTY', '流式识别没有返回文字', '换一段有人声/歌声的音频');
  return {
    ok: true,
    provider: 'local-stream',
    model: STREAM_MODEL,
    text,
    segments: [{ from: 0, to: Number(durationSec.toFixed(3)), text }],
    partials: result.partials || partials,
    stream: { model: STREAM_MODEL, chunks: Math.ceil(pcm.length / chunkBytes), durationSec: Number(durationSec.toFixed(3)), finalSeen },
    ms: Math.max(0, now() - started),
  };
}
