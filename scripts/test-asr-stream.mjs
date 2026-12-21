#!/usr/bin/env node
/**
 * 标签：gate（mock WebSocket/服务；不启动真 server、不联网、不碰真实 data/）
 *
 * P54-R11：流式听写（sherpa-onnx online websocket + Node 全局 WebSocket）。
 * 钉住：模型/服务路径、参数、float32 分块、PARTIAL 节流/格式、Done!/is_final 收尾、
 *       空结果/超时/模型缺失/服务启动失败错误码，以及 `listen --stream` 的 PARTIAL 接线。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-asr-stream-'));
if (!TMP.startsWith(path.join(os.tmpdir(), 'genzai-asr-stream-'))) throw new Error(`临时目录越界：${TMP}`);
const ROOT = path.join(TMP, 'video-root');
process.env.GENZAI_DATA_HOME = path.join(TMP, 'data');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

// 假模型/二进制：只做存在性判断，不会真启动。
const streamDir = path.join(ROOT, 'models', 'streaming');
fs.mkdirSync(streamDir, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'bin', 'sherpa-onnx'), { recursive: true });
for (const name of [
  'tokens.txt', 'encoder-epoch-99-avg-1.int8.onnx', 'decoder-epoch-99-avg-1.int8.onnx',
  'joiner-epoch-99-avg-1.int8.onnx', 'silero_vad_v5.onnx',
]) fs.writeFileSync(path.join(streamDir, name), 'stub');
fs.writeFileSync(path.join(ROOT, 'bin', 'sherpa-onnx', 'sherpa-onnx-online-websocket-server.exe'), 'stub');

const stream = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-stream.mjs');
const listen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/listen.mjs');

const wavPath = path.join(TMP, 'speech.wav');
function writeWav16(file, { seconds = 1, sampleRate = 16000, value = 0.25 } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) data.writeInt16LE(Math.round(value * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}
writeWav16(wavPath, { seconds: 1 });

try {
  // ── 1) 路径/状态/参数 ───────────────────────────────────────────────────
  const paths = stream.streamPaths({ root: ROOT });
  ok(paths.dir === streamDir && paths.exe.endsWith('sherpa-onnx-online-websocket-server.exe'), '模型目录/服务 exe 路径');
  ok(paths.encoder.endsWith('.int8.onnx') && paths.files.encoder.includes('int8'), '优先 int8 模型');
  const status = stream.streamModelStatus({ root: ROOT });
  ok(status.installed === true && status.ready === true && status.missing.length === 0, '模型齐全 → installed/ready');
  ok(stream.streamModelStatus({ root: path.join(TMP, 'empty') }).installed === false, '空根 → 未安装');
  const args = stream.streamServerArgs({ root: ROOT, port: 6012 });
  ok(args.includes('--port=6012') && args.includes('--provider=cpu'), 'server 参数端口/CPU');
  ok(args.some((a) => a.startsWith('--tokens=')) && args.some((a) => a.startsWith('--encoder=')) && args.some((a) => a.startsWith('--decoder=')) && args.some((a) => a.startsWith('--joiner=')), 'server 参数 tokens/encoder/decoder/joiner');
  ok(args.some((a) => a.includes('int8.onnx')), '参数用 int8 权重');

  // ── 2) 纯函数：回包/格式化/节流 ─────────────────────────────────────────
  const parsed = stream.parseStreamReply('{"text":"你好","is_final":true,"tokens":[1],"timestamps":[0.1]}');
  ok(parsed.ok === true && parsed.text === '你好' && parsed.isFinal === true, '回包解析 text/is_final');
  ok(stream.parseStreamReply('not json').ok === false, '坏回包 → 可读错误');
  ok(stream.parseStreamReply('Done!').ok === false, 'Done! 不是 JSON（由上层单独收尾）');
  ok(stream.formatPartialLine(3.6, ' 当前   一句 ') === 'PARTIAL: [00:03] 当前 一句', 'PARTIAL 格式 mm:ss + 压空白');
  ok(stream.formatPartialLine(65, 'a'.repeat(200)).length <= 'PARTIAL: [01:05] '.length + 120, 'PARTIAL 文本截断 ≤120 字');
  let fakeNow = 0;
  const allow = stream.createPartialThrottle({ maxPerSec: 2, now: () => fakeNow });
  ok(allow() === true && allow() === true && allow() === false, '节流：同一秒第 3 行丢弃');
  fakeNow = 1001;
  ok(allow() === true, '跨秒重置');
  const streamStatus = await stream.transcribeStream({ wavPath, root: path.join(TMP, 'empty') });
  ok(streamStatus.ok === false && streamStatus.code === 'ASR_STREAM_MODEL', '模型缺失 → ASR_STREAM_MODEL');

  // ── 3) mock WebSocket：float32 分块 + PARTIAL + Done! 收尾 ──────────────
  class MockWs {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; MockWs.last = this; setTimeout(() => this.onopen?.(), 0); }
    send(data) {
      this.sent.push(data);
      if (data === 'Done') {
        const text = MockWs.finalText;
        if (text) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ text, is_final: false }) }), 0);
        setTimeout(() => this.onmessage?.({ data: 'Done!' }), 5);
      }
    }
    close() { this.closed = true; }
  }
  MockWs.finalText = '你好世界';
  const partials = [];
  const result = await stream.transcribeStream({
    wavPath, root: ROOT, server: { ok: true, port: 6011 }, WebSocketImpl: MockWs,
    onPartial: (item) => partials.push(item), timeoutMs: 5000,
  });
  ok(result.ok === true && result.text === '你好世界', '流式识别成功 + 最终文本');
  ok(result.provider === 'local-stream' && result.model.includes('zipformer'), 'provider/model');
  ok(partials.length === 1 && partials[0].text === '你好世界', 'onPartial 收到新句');
  ok(result.partials.length === 1 && result.stream.chunks === 2, 'partials 与分块数（1s / 0.5s）');
  const binary = MockWs.last.sent.filter((item) => Buffer.isBuffer(item));
  ok(binary.length === 2, '0.5s 一块（1s → 2 块）');
  ok(binary.every((buf) => buf.length === 32000), '每块 0.5s * 16000 * float32 = 32000B');
  ok(MockWs.last.sent[MockWs.last.sent.length - 1] === 'Done', '发完音频发 Done');
  ok(result.segments[0].from === 0 && result.segments[0].to === 1, 'segments 覆盖窗口');
  ok(result.partials[0].atMs >= 0 && result.partials[0].timeSec <= 1, 'partial 带时间/耗时');

  // empty：服务端 Done! 但没有文字
  MockWs.finalText = '';
  const empty = await stream.transcribeStream({ wavPath, root: ROOT, server: { ok: true }, WebSocketImpl: MockWs, timeoutMs: 5000 });
  ok(empty.ok === false && empty.code === 'ASR_STREAM_EMPTY', '空结果 → ASR_STREAM_EMPTY');

  // timeout：永远不回包
  class SilentWs extends MockWs {
    send(data) { this.sent.push(data); }
  }
  const timeout = await stream.transcribeStream({ wavPath, root: ROOT, server: { ok: true }, WebSocketImpl: SilentWs, timeoutMs: 1000 });
  ok(timeout.ok === false && timeout.code === 'ASR_STREAM_TIMEOUT', '无回包 → ASR_STREAM_TIMEOUT');

  // WS error
  class ErrorWs extends MockWs {
    send(data) { this.sent.push(data); setTimeout(() => this.onerror?.({}), 0); }
  }
  const wsErr = await stream.transcribeStream({ wavPath, root: ROOT, server: { ok: true }, WebSocketImpl: ErrorWs, timeoutMs: 3000 });
  ok(wsErr.ok === false && wsErr.code === 'ASR_STREAM_WS', 'WebSocket 错误 → ASR_STREAM_WS');

  // 没有全局 WebSocket
  const noWs = await stream.transcribeStream({ wavPath, root: ROOT, server: { ok: true }, WebSocketImpl: null });
  ok(noWs.ok === false && noWs.code === 'ASR_STREAM_WS', '没有 WebSocket → ASR_STREAM_WS');

  // ── 4) startStreamServer：缺 exe/模型 → 明确错误 ────────────────────────
  const missingExe = await stream.startStreamServer({ root: path.join(TMP, 'empty'), spawnImpl: () => { throw new Error('不应 spawn'); } });
  ok(missingExe.ok === false && /找不到/.test(missingExe.error), '缺 server exe → 启动失败可读');
  const spawnCalls = [];
  const handle = await stream.startStreamServer({
    root: ROOT, port: 6013,
    spawnImpl: (bin, argv, opts) => { spawnCalls.push({ bin, argv, opts }); return { pid: 123, kill() {}, on() {} }; },
    waitForPortImpl: async () => true,
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
  });
  ok(handle.ok === true && handle.pid === 123, '启动成功（mock spawn）');
  ok(spawnCalls[0].opts.windowsHide === true, '隐藏窗口');
  ok(spawnCalls[0].argv.includes('--port=6013'), '端口透传');
  handle.stop();
  ok(handle.status().running === false, 'stop 后 running=false');

  // ── 5) listen --stream：PARTIAL 接线 + JSON partials/stream ──────────────
  const parsedArgs = listen.parseListenArgs(['BV1stream', '--stream', '--language', 'zh']);
  ok(parsedArgs.ok === true && parsedArgs.stream === true && parsedArgs.language === 'zh', 'listen 解析 --stream/--language');
  ok(listen.parseListenArgs(['BV1', '--stream', '--language', 'en']).code === 'ASR_LANGUAGE', '流式 + 英文 → ASR_LANGUAGE');
  ok(listen.parseListenArgs(['BV1', '--language', 'ko']).ok === true, 'listen 接受韩语');
  ok(listen.parseListenArgs(['BV1', '--language', 'fr']).code === 'ASR_LANGUAGE', 'listen 拒绝非法语言');

  const emitted = [];
  const runResult = await listen.runListen({
    argv: ['BV1stream', '--stream'],
    emit: (line) => emitted.push(String(line)),
    deps: {
      ffmpeg: 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: { kind: 'file', title: '样片', duration: 2, video: { kind: 'file', file: 'x.wav' } } }),
      makeTempDir: () => { const dir = path.join(TMP, 'stream-tmp'); fs.mkdirSync(dir, { recursive: true }); return dir; },
      cleanupTempDir: () => {},
      extractWav: ({ outPath }) => { writeWav16(outPath, { seconds: 2 }); return { ok: true, outPath, bytes: 1000 }; },
      transcribeStream: async (opts) => {
        opts.onPartial?.({ text: '你', timeSec: 0.5, atMs: 100 });
        opts.onPartial?.({ text: '你好', timeSec: 1.2, atMs: 300 });
        return {
          ok: true, provider: 'local-stream', model: stream.STREAM_MODEL, text: '你好',
          segments: [{ from: 0, to: 2, text: '你好' }],
          partials: [{ text: '你', timeSec: 0.5, atMs: 100 }, { text: '你好', timeSec: 1.2, atMs: 300 }],
          stream: { model: stream.STREAM_MODEL, chunks: 4, durationSec: 2, finalSeen: true }, ms: 400,
          lang: 'zh',
        };
      },
    },
  });
  ok(runResult.ok === true && runResult.exitCode === 0, 'listen --stream 成功');
  ok(emitted.some((line) => line.startsWith('PARTIAL: [')), '输出 PARTIAL 行');
  ok(emitted.some((line) => line.includes('台词: 你好')), '结束仍输出台词');
  ok(runResult.json && Array.isArray(runResult.json.partials) && runResult.json.stream?.chunks === 4, 'JSON 带 partials/stream');
  const jsonEmitted = [];
  const jsonRun = await listen.runListen({
    argv: ['BV1stream', '--stream', '--json'],
    emit: (line) => jsonEmitted.push(String(line)),
    deps: {
      ffmpeg: 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: { kind: 'file', title: '样片', duration: 2, video: { kind: 'file', file: 'x.wav' } } }),
      makeTempDir: () => { const dir = path.join(TMP, 'stream-tmp2'); fs.mkdirSync(dir, { recursive: true }); return dir; },
      cleanupTempDir: () => {},
      extractWav: ({ outPath }) => { writeWav16(outPath, { seconds: 2 }); return { ok: true, outPath, bytes: 1000 }; },
      transcribeStream: async () => ({
        ok: true, provider: 'local-stream', model: stream.STREAM_MODEL, text: '你好',
        segments: [{ from: 0, to: 2, text: '你好' }], partials: [], stream: { chunks: 4 }, ms: 1,
      }),
    },
  });
  ok(jsonRun.ok === true && jsonEmitted.length === 1 && JSON.parse(jsonEmitted[0]).partials.length === 0, '--stream --json 只输出 JSON（不混 PARTIAL）');
} finally {
  if (TMP.startsWith(path.join(os.tmpdir(), 'genzai-asr-stream-'))) fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-asr-stream: ${passed} 项断言通过`);
