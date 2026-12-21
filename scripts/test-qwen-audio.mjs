#!/usr/bin/env node
/**
 * 标签：gate（纯 mock；不启动真边车、不加载模型、不联网、不写真实 data/）
 *
 * P54-R10：Qwen2-Audio 7B 边车客户端。
 * 钉住：默认关 0 进程/0 租约；未装 → QWEN_AUDIO_MODEL；租约忙 → RWEN_AUDIO_BUSY；
 *       启动前申请 voice 租约、失败/超时/OOM 释放租约；token 只进 x-qwen-token 头且错误里被抹掉；
 *       请求超时/边车没起/OOM/路径越界错误码；停止/卸载释放租约；只读状态不 spawn。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qwen-audio-'));
if (!TMP.startsWith(path.join(os.tmpdir(), 'genzai-qwen-audio-'))) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const qa = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/qwen-audio.mjs');

const VIDEO_ROOT = path.join(TMP, 'video-root');
const VENV_PY = path.join(VIDEO_ROOT, 'venv-qwen', 'Scripts', 'python.exe');
const MODEL_DIR = path.join(VIDEO_ROOT, 'models', 'qwen2-audio');
const TMP_DIR = path.join(VIDEO_ROOT, 'tmp');
for (const file of [
  VENV_PY,
  path.join(MODEL_DIR, 'config.json'),
  path.join(MODEL_DIR, 'preprocessor_config.json'),
  path.join(MODEL_DIR, 'model-00001-of-00001.safetensors'),
]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}
fs.mkdirSync(TMP_DIR, { recursive: true });
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qwen-outside-'));
if (!OUTSIDE.startsWith(path.join(os.tmpdir(), 'genzai-qwen-outside-'))) throw new Error('外部临时目录越界');
const insideWav = path.join(TMP_DIR, 'inside.wav');
fs.writeFileSync(insideWav, 'RIFF0000WAVEfmt ');
const outsideWav = path.join(OUTSIDE, 'outside.wav');
fs.writeFileSync(outsideWav, 'RIFF0000WAVEfmt ');

function makeLease({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    acquire: async (opts) => {
      calls.push(['acquire', opts]);
      if (fail) return { ok: false, code: 'GPU_BUSY', error: '显存租约被占用', hint: '等画画跑完' };
      return { ok: true, lease: { id: 'lease-1', kind: 'voice', pid: process.pid } };
    },
    release: async (lease) => { calls.push(['release', lease]); return { ok: true }; },
  };
}

function makeSpawn(pid = process.pid) {
  const calls = [];
  const fn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid, unref() {} }; };
  fn.calls = calls;
  return fn;
}

function healthFetch(body, { status = 200, capture = [] } = {}) {
  const fn = async (url, init = {}) => {
    capture.push({ url, init });
    return { ok: status >= 200 && status < 400, status, json: async () => body };
  };
  fn.capture = capture;
  return fn;
}

try {
  // ── 1) 路径 / token / 安装判断 ──────────────────────────────────────────
  const paths = qa.qwenAudioPaths({ root: VIDEO_ROOT });
  ok(paths.tokenFile === path.join(TMP, 'state', 'qwen-audio.token'), 'token 在 <数据根>/state/qwen-audio.token');
  ok(paths.pidFile === path.join(TMP, 'state', 'qwen2-audio.pid'), 'pid 在 <数据根>/state');
  ok(paths.python === VENV_PY && paths.modelDir === MODEL_DIR, 'venv-qwen / 模型目录路径');
  ok(paths.serverScript.endsWith(path.join('server', 'qwen2_audio_server.py')) && fs.existsSync(paths.serverScript), '边车脚本存在');
  ok(paths.allowRoots.includes(path.resolve(TMP)) && paths.allowRoots.includes(path.resolve(TMP_DIR)), '允许根 = 数据根 + 视频 tmp');

  const install = qa.qwenAudioInstalled({ root: VIDEO_ROOT });
  ok(install.installed === true && install.shards === 1 && install.missing.length === 0, 'venv + config + safetensors → 已安装');
  ok(qa.qwenAudioInstalled({ root: path.join(TMP, 'empty-root') }).installed === false, '空根 → 未安装');

  const tokenFile = paths.tokenFile;
  const token1 = qa.ensureQwenToken(tokenFile);
  ok(token1.ok === true && token1.created === true && /^[0-9a-f]{64}$/.test(token1.token), '首次生成 64 位 hex token');
  ok(fs.readFileSync(tokenFile, 'utf8').trim() === token1.token, 'token 已落盘');
  const token2 = qa.ensureQwenToken(tokenFile);
  ok(token2.created === false && token2.token === token1.token, '已有 token 复用、不重复生成');
  ok(qa.readQwenToken(tokenFile) === token1.token, 'readQwenToken 读回');
  fs.writeFileSync(path.join(TMP, 'state', 'bad.token'), 'not-a-token');
  ok(qa.readQwenToken(path.join(TMP, 'state', 'bad.token')) === '', '形状不对 token 视为空');
  const token = token1.token;

  // ── 2) /health：token 头、loaded、401、超时、脱敏 ─────────────────────
  {
    const capture = [];
    const fetchImpl = healthFetch({ ok: true, loaded: true, model: 'Qwen2-Audio-7B-Instruct', quant: 'bnb4', device: 'cuda:0', vramMiB: 6000, idleMs: 12, uptimeMs: 34 }, { capture });
    const health = await qa.qwenHealth({ root: VIDEO_ROOT, fetchImpl });
    ok(health.ok === true && health.loaded === true && health.vramMiB === 6000, 'health 解析 loaded/vram');
    ok(capture[0].init.headers['x-qwen-token'] === token, 'health 用 x-qwen-token 头');
    ok(capture[0].url.endsWith(':8767/health'), 'health 默认端口 8767');
  }
  {
    const fetchImpl = healthFetch({ ok: false, code: 'QWEN_AUDIO_TOKEN_REQUIRED' }, { status: 401 });
    const health = await qa.qwenHealth({ root: VIDEO_ROOT, fetchImpl });
    ok(health.ok === false && health.code === 'QWEN_AUDIO_TOKEN', '401 → QWEN_AUDIO_TOKEN');
  }
  {
    const fetchImpl = async () => { throw Object.assign(new Error('fetch failed'), { name: 'TypeError' }); };
    const before = fs.existsSync(paths.pidFile);
    const health = await qa.qwenHealth({ root: VIDEO_ROOT, fetchImpl });
    ok(health.ok === false && health.code === 'QWEN_AUDIO_DOWN', '连不上 → QWEN_AUDIO_DOWN');
    ok(fs.existsSync(paths.pidFile) === before, '探活不写 pid/不 spawn');
  }
  {
    const leak = `失败 ${token} 结束`;
    const fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, code: 'QWEN_AUDIO_HEALTH', error: leak }) });
    const health = await qa.qwenHealth({ root: VIDEO_ROOT, fetchImpl });
    ok(!health.error.includes(token) && health.error.includes('***'), 'health 错误里 token 被抹掉');
  }

  // ── 3) 默认关 / 未装 / 租约忙：不 spawn ──────────────────────────────────
  {
    const spawnImpl = makeSpawn();
    const lease = makeLease();
    const off = await qa.startQwenAudio({ root: VIDEO_ROOT, enabled: false, spawnImpl, gpuLease: lease });
    ok(off.ok === false && off.code === 'QWEN_AUDIO_OFF', '默认关 → QWEN_AUDIO_OFF');
    ok(spawnImpl.calls.length === 0 && lease.calls.length === 0, '关着 0 进程/0 租约');

    const missing = await qa.startQwenAudio({ root: path.join(TMP, 'empty-root'), enabled: true, spawnImpl, gpuLease: lease });
    ok(missing.ok === false && missing.code === 'QWEN_AUDIO_MODEL', '未装 → QWEN_AUDIO_MODEL');
    ok(spawnImpl.calls.length === 0 && lease.calls.length === 0, '未装不 spawn/不申请租约');

    const busy = await qa.startQwenAudio({ root: VIDEO_ROOT, enabled: true, spawnImpl, gpuLease: makeLease({ fail: true }) });
    ok(busy.ok === false && busy.code === 'QWEN_AUDIO_BUSY', '租约忙 → QWEN_AUDIO_BUSY');
    ok(spawnImpl.calls.length === 0, '租约忙不 spawn');
  }

  // ── 4) 启动：先申请 voice 租约，再 spawn；成功不释放 ─────────────────────
  {
    const lease = makeLease();
    const spawnImpl = makeSpawn(process.pid);
    const fetchImpl = healthFetch({ ok: true, loaded: true, quant: 'bnb4', vramMiB: 6100, idleMs: 5, uptimeMs: 9 });
    const started = await qa.startQwenAudio({
      root: VIDEO_ROOT, enabled: true, spawnImpl, gpuLease: lease, fetchImpl,
      waitMs: 1000, intervalMs: 5, config: { maxMemoryGiB: 6, idleMs: 600000 },
    });
    ok(started.ok === true && started.already === false && started.pid === process.pid, '启动成功');
    ok(lease.calls[0][0] === 'acquire' && lease.calls[0][1].kind === 'voice', '启动前申请 voice 租约');
    ok(lease.calls[0][1].estMB >= 6144, '租约估算显存 ≥6GiB');
    ok(lease.calls.filter((call) => call[0] === 'release').length === 0, '运行中不释放租约');
    ok(spawnImpl.calls.length === 1, '只 spawn 一次');
    const args = spawnImpl.calls[0].args;
    ok(args.includes('--host') && args[args.indexOf('--host') + 1] === '127.0.0.1', '只绑 127.0.0.1');
    ok(args.includes('--quant') && args[args.indexOf('--quant') + 1] === 'bnb4', '传 bnb4');
    ok(args.includes('--token-file') && args[args.indexOf('--token-file') + 1] === tokenFile, '传 token 文件路径（值不进返回值）');
    ok(args.includes('--max-memory-gib') && args[args.indexOf('--max-memory-gib') + 1] === '6', '传 max_memory=6');
    ok(spawnImpl.calls[0].opts.windowsHide === true && spawnImpl.calls[0].opts.detached === true, '隐藏窗口 + detached');
    const pidFile = qa.readPidFile(paths.pidFile);
    ok(pidFile?.pid === process.pid && pidFile?.port === 8767, 'pid 文件写入');
    ok(!JSON.stringify(started).includes(token), '启动返回不含 token');
    fs.rmSync(paths.pidFile, { force: true });
  }

  // ── 5) 启动失败/超时/OOM：释放租约、杀进程 ──────────────────────────────
  {
    const lease = makeLease();
    const killed = [];
    const fetchImpl = healthFetch({ ok: true, loaded: false });
    fs.writeFileSync(paths.logFile, 'loading...\nCUDA out of memory (试)\n');
    const started = await qa.startQwenAudio({
      root: VIDEO_ROOT, enabled: true, spawnImpl: makeSpawn(process.pid), gpuLease: lease, fetchImpl,
      waitMs: 80, intervalMs: 5, killImpl: (pid, sig) => { killed.push([pid, sig]); return true; }, config: { maxMemoryGiB: 6 },
    });
    ok(started.ok === false && started.code === 'QWEN_AUDIO_OOM', '超时日志含 OOM → QWEN_AUDIO_OOM');
    ok(lease.calls.some((call) => call[0] === 'release'), 'OOM 释放租约');
    ok(killed.length === 1 && killed[0][0] === process.pid, '超时杀进程');
    fs.rmSync(paths.logFile, { force: true });
    fs.rmSync(paths.pidFile, { force: true });
  }
  {
    const lease = makeLease();
    const fetchImpl = healthFetch({ ok: true, loaded: false });
    const started = await qa.startQwenAudio({
      root: VIDEO_ROOT, enabled: true, spawnImpl: makeSpawn(process.pid), gpuLease: lease, fetchImpl,
      waitMs: 30, intervalMs: 5, killImpl: () => true, config: { maxMemoryGiB: 6 },
    });
    ok(started.ok === false && started.code === 'QWEN_AUDIO_START' && /秒还没就绪/.test(started.error), '普通超时 → QWEN_AUDIO_START');
    ok(lease.calls.some((call) => call[0] === 'release'), '普通超时也释放租约');
    fs.rmSync(paths.pidFile, { force: true });
  }

  // ── 6) 停止 / 卸载：释放租约 ────────────────────────────────────────────
  {
    fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 999999, port: 8767, startedAt: 1 }));
    const capture = [];
    const fetchImpl = healthFetch({ ok: true }, { capture });
    const lease = makeLease();
    const stopped = await qa.stopQwenAudio({ root: VIDEO_ROOT, fetchImpl, gpuLease: lease, lease: { id: 'lease-1', kind: 'voice' } });
    ok(stopped.ok === true && stopped.stopped === true, 'stop 成功');
    ok(capture[0].url.endsWith('/shutdown') && capture[0].init.method === 'POST', 'stop 先 POST /shutdown');
    ok(lease.calls.some((call) => call[0] === 'release'), 'stop 释放租约');
    ok(fs.existsSync(paths.pidFile) === false, 'stop 清 pid 文件');
  }
  {
    fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 999999, port: 8767, startedAt: 1 }));
    const capture = [];
    const fetchImpl = healthFetch({ ok: true }, { capture });
    const lease = makeLease();
    const unloaded = await qa.unloadQwenAudio({ root: VIDEO_ROOT, fetchImpl, gpuLease: lease, lease: { id: 'lease-1' } });
    ok(unloaded.ok === true && unloaded.released === true, 'unload 成功');
    ok(capture[0].url.endsWith('/unload'), 'unload 调 /unload');
    ok(lease.calls.some((call) => call[0] === 'release'), 'unload 释放租约');
    fs.rmSync(paths.pidFile, { force: true });
  }

  // ── 7) 请求 /audio/understand：归一/超时/OOM/路径 ───────────────────────
  {
    const capture = [];
    const fetchImpl = healthFetch({
      ok: true, model: 'Qwen2-Audio-7B-Instruct', quant: 'bnb4', ms: 1234, vramMiB: 6123,
      emotion: { label: '治愈', score: 0.72 }, instruments: ['钢琴', '弦乐'], genre: ['流行'],
      description: '温柔的歌', segments: [{ startSec: 0, endSec: 12, text: '第一段' }],
    }, { capture });
    const result = await qa.understandQwenAudio({
      path: insideWav, question: '什么情绪？', fromSec: 0, toSec: 30, maxNewTokens: 9999, root: VIDEO_ROOT, fetchImpl,
    });
    ok(result.ok === true && result.emotion.label === '治愈' && result.emotion.score === 0.72, '理解结果归一 emotion');
    ok(result.instruments.join(',') === '钢琴,弦乐' && result.genre[0] === '流行', 'instruments/genre 归一');
    ok(result.description === '温柔的歌' && result.segments[0].text === '第一段', 'description/segments 归一');
    ok(result.ms === 1234 && result.vramMiB === 6123, 'ms/vram 透传');
    const sent = JSON.parse(capture[0].init.body);
    ok(sent.path === insideWav && sent.maxNewTokens === 1024, '请求体路径 + maxNewTokens 钳到 1024');
    ok(sent.fromSec === 0 && sent.toSec === 30, '请求体时间窗');
    ok(capture[0].init.headers['x-qwen-token'] === token, 'understand 用 x-qwen-token 头');
  }
  {
    const fetchImpl = async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); };
    const result = await qa.understandQwenAudio({ path: insideWav, root: VIDEO_ROOT, fetchImpl, timeoutMs: 1000 });
    ok(result.ok === false && result.code === 'QWEN_AUDIO_TIMEOUT', '超时 → QWEN_AUDIO_TIMEOUT');
  }
  {
    const fetchImpl = async () => ({
      ok: false, status: 500,
      json: async () => ({ ok: false, code: 'QWEN_AUDIO_OOM', error: 'CUDA out of memory', hint: '已退回 CLAP' }),
    });
    const result = await qa.understandQwenAudio({ path: insideWav, root: VIDEO_ROOT, fetchImpl });
    ok(result.ok === false && result.code === 'QWEN_AUDIO_OOM' && result.oom === true, 'OOM → QWEN_AUDIO_OOM + oom');
    ok(/CLAP/.test(result.hint), 'OOM hint 指向 CLAP');
  }
  {
    const fetchImpl = async () => { throw new Error(`boom ${token}`); };
    const result = await qa.understandQwenAudio({ path: insideWav, root: VIDEO_ROOT, fetchImpl });
    ok(result.ok === false && !result.error.includes(token), '请求异常错误里 token 被抹掉');
  }
  {
    const fetchImpl = healthFetch({ ok: true });
    const missing = await qa.understandQwenAudio({ path: 'C:/nope/x.wav', root: VIDEO_ROOT, fetchImpl });
    ok(missing.ok === false && missing.code === 'QWEN_AUDIO_PATH', '不存在路径 → QWEN_AUDIO_PATH');
    const staged = await qa.stageWavForQwen(outsideWav, { root: VIDEO_ROOT });
    ok(staged.ok === true && staged.staged === true && staged.file.startsWith(path.join(TMP_DIR, 'genzai-qwen-')), '外部 wav 复制进视频 tmp');
    fs.rmSync(staged.file, { force: true });
  }
  {
    let leakedPath = '';
    let cleanedDuringRequest = false;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      leakedPath = body.path;
      cleanedDuringRequest = fs.existsSync(body.path);
      return { ok: true, status: 200, json: async () => ({ ok: true, description: 'x', emotion: null, instruments: [], genre: [], segments: [], ms: 1, vramMiB: 1 }) };
    };
    const result = await qa.understandQwenAudio({ path: outsideWav, root: VIDEO_ROOT, fetchImpl });
    ok(result.ok === true && leakedPath.startsWith(path.join(TMP_DIR, 'genzai-qwen-')), '外部 wav 请求前已 staged');
    ok(cleanedDuringRequest === true && fs.existsSync(leakedPath) === false, '请求完删 staged 临时 wav');
  }

  // ── 8) 只读状态：不 spawn、未跑也可读 ───────────────────────────────────
  {
    fs.rmSync(paths.pidFile, { force: true });
    const spawnImpl = makeSpawn();
    const status = await qa.qwenAudioStatus({ root: VIDEO_ROOT, fetchImpl: healthFetch({ ok: true }) });
    ok(status.installed === true && status.running === false && status.loaded === false, '未跑状态：已安装/未运行');
    ok(status.code === 'QWEN_AUDIO_DOWN' && /启动/.test(status.hint), '未跑 hint 指到启动');
    ok(spawnImpl.calls.length === 0, '只读状态不 spawn');
  }
  {
    fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: process.pid, port: 8767, startedAt: 1 }));
    const fetchImpl = healthFetch({ ok: true, loaded: true, quant: 'bnb4', device: 'cuda:0', vramMiB: 6000, idleMs: 100, uptimeMs: 200 });
    const status = await qa.qwenAudioStatus({ root: VIDEO_ROOT, fetchImpl });
    ok(status.running === true && status.loaded === true && status.vramMiB === 6000, '运行中状态');
    ok(status.pid === process.pid && status.quant === 'bnb4' && status.device === 'cuda:0', '运行中 pid/quant/device');
    fs.rmSync(paths.pidFile, { force: true });
  }
  ok(qa.readLogTail(path.join(VIDEO_ROOT, 'logs', 'none.log')) === '', '读不存在的日志返回空');

  // ── 8b) 边车 JSON 解析容错：转义引号 / ```json 围栏 / 前后废话 ──────────
  const REAL_PY = process.env.GENZAI_QWEN_PYTHON || path.join('<本机路径>', 'genzai-video', 'venv-qwen', 'Scripts', 'python.exe');
  if (fs.existsSync(REAL_PY)) {
    const parserScript = path.join(TMP, 'parse-test.py');
    fs.writeFileSync(parserScript, [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(path.resolve(import.meta.dirname, '..'), 'plugins', 'dsh-genzai-sim-agi', 'server'))})`,
      'import qwen2_audio_server as q',
      'cases = [',
      '  \'{"emotion": "悲伤", "instruments": ["钢琴"], "genre": ["古典"], "description": "x"}\',',
      '  \'{\\\\"emotion\\\\": \\\\"悲伤\\\\", \\\\"instruments\\\\": [\\\\"钢琴\\\\"], \\\\"genre\\\\": \\\\"古典\\\\", \\\\"description\\\\": \\\\"x\\\\"}\',',
      '  \'```json\\n{"emotion":"欢快"}\\n```\',',
      '  \'{"emotion":"治愈"} 前面有废话\',',
      ']',
      'print(json.dumps([q.parse_json_reply(c) for c in cases], ensure_ascii=False))',
    ].join('\n'));
    const res = spawnSync(REAL_PY, [parserScript], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    const parsed = res.status === 0 ? JSON.parse(res.stdout) : [];
    ok(parsed[0]?.emotion === '悲伤' && parsed[0]?.instruments?.[0] === '钢琴', '解析正常 JSON', `${res.status} ${res.error?.code || ''} ${res.stderr || ''}`);
    ok(parsed[1]?.emotion === '悲伤' && parsed[1]?.genre === '古典', '解析被转义成 \\\\" 的 JSON（真实复跑踩到）');
    ok(parsed[2]?.emotion === '欢快', '解析 ```json 围栏');
    ok(parsed[3]?.emotion === '治愈', '解析前后废话');
  }

  // ── 9) 安装器 --check：只查不下载、不建大目录 ────────────────────────────
  {
    const installer = path.join(path.resolve(import.meta.dirname, '..'), 'plugins', 'dsh-genzai-sim-agi', 'scripts', 'install-qwen2-audio.mjs');
    const checkRoot = path.join(TMP, 'check-root');
    const checkPy = path.join(TMP, 'check-python');
    const env = { ...process.env, GENZAI_VIDEO_ROOT: checkRoot, GENZAI_PYTHON_HOME: checkPy };
    const res = spawnSync(process.execPath, [installer, '--check', '--json'], { env, encoding: 'utf8', timeout: 120000 });
    ok(res.status === 1, '空环境 --check 退出码 1（未就绪）', res.stderr);
    const payload = JSON.parse(res.stdout);
    ok(payload.ok === false && Array.isArray(payload.checks) && payload.checks.length >= 10, '--check 输出 JSON + 检查项');
    ok(payload.checks.some((item) => item.id === 'base-python' && item.ok === false), '--check 识别基础 Python 缺失');
    ok(payload.checks.some((item) => item.id === 'model' && item.ok === false), '--check 识别模型未装');
    ok(!fs.existsSync(checkRoot) && !fs.existsSync(checkPy), '--check 不建 venv/模型目录');
    const help = spawnSync(process.execPath, [installer, '--help'], { env, encoding: 'utf8', timeout: 60000 });
    ok(help.status === 0 && /--apply/.test(help.stdout) && /--probe/.test(help.stdout), '安装器 --help 列出三种用法');
  }
} finally {
  if (TMP.startsWith(path.join(os.tmpdir(), 'genzai-qwen-audio-'))) fs.rmSync(TMP, { recursive: true, force: true });
  if (OUTSIDE.startsWith(path.join(os.tmpdir(), 'genzai-qwen-outside-'))) fs.rmSync(OUTSIDE, { recursive: true, force: true });
}

console.log(`✅ test-qwen-audio: ${passed} 项断言通过`);
