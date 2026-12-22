/**
 * @file lib/capabilities/audio-local.js
 * @role P76-S4 本地听音主栈（audio.cpp CLI / Mirli 工作台 / 隔离 venv 侧车）：路径与只读健康、受控 ffmpeg 抽音轨、Fun-ASR-Nano 转写、FireRedVAD 语音检测、Mel-Band RoFormer 人声/伴奏分离、MOSS 分人/HeartTranscriptor 音乐转写的真实调用入口。
 * @exports resolveAudioPaths, probeMirli, runProcess, probeDurationMs, extractAudio16k, extractAudio44kStereo, readAudioStackStatus, transcribeFile, separateFile, diarizeFile, musicFile, trackFile, runSidecar, smokeSummary
 * @note 不写日志/结果里的密钥；不发收费请求；不下载权重；不启动/结束用户服务（Mirli 只读 GET /api/health）。
 *       未真跑验证的模型一律不报 ready（见 VERIFICATION）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  domainError, resolveControlledMedia, storeArtifact, withTempDir, mimeForExt, writeJsonAtomic,
} from './audio-media.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIDECAR_DIR = path.join(HERE, 'audio-sidecar');

export const DEFAULT_CLI = '<本机路径>';
export const DEFAULT_MODELS_ROOT = '<本机路径>';
export const DEFAULT_MIRLI_URL = 'http://127.0.0.1:17494';
export const DEFAULT_MAX_MEDIA_BYTES = 500 * 1024 * 1024;
export const MAX_CLI_TEXT_OUTPUT = 4 * 1024 * 1024;

/**
 * 本轮真实本地冒烟结论；未验证的能力不会被健康报成 ready。
 * 证据：_work/P76/s4/logs/smoke-*.log（P76）；_work/P80/s5/logs/（P80 MOSS 真跑，工作区外，不进 git）。
 * P80-S5（2026-12-22）：MOSS 真跑通过——隔离目录 transformers 5.6.0（P76 venv 的 4.57.6 缺 torch_compilable_check）
 * + 16.11s 合成双人样本（SAPI 中文女声/英文男声）→ speakers=[S01,S02]、4 段带时间码；CPU 约 22s。
 * 注意：样本是合成的，**不是真人音质/分人准确率验收**；不随包分发 transformers 隔离目录。
 */
export const VERIFICATION = Object.freeze({
  'fun-asr-nano-2512': Object.freeze({ verified: true, at: '2026-12-19', evidence: '_work/P76/s4/logs/smoke-local-models.log' }),
  'firered-vad-f32': Object.freeze({ verified: true, at: '2026-12-19', evidence: '_work/P76/s4/logs/smoke-local-models.log' }),
  'mel-band-roformer': Object.freeze({ verified: true, at: '2026-12-19', evidence: '_work/P76/s4/logs/smoke-local-models.log' }),
  'moss-transcribe-diarize': Object.freeze({
    verified: true,
    at: '2026-12-22',
    evidence: '_work/P80/s5/logs/moss-smoke-2026-12-21T17-23-59-291Z.json',
    note: '真跑通过：合成双人样本 16.11s → 两个说话人、4 段带时间码；需隔离目录 transformers>=5.6（GENZAI_AUDIO_SIDECAR_PYTHONPATH），旧 venv 的 4.57.6 缺 torch_compilable_check。样本为合成，不是真人分人准确率验收',
  }),
  'hearttranscriptor': Object.freeze({ verified: true, at: '2026-12-19', evidence: '_work/P76/s4/logs/smoke-heart.log', note: '隔离 venv（只读复用旧 venv 的 torch/transformers）CPU 19.5s 出歌词；模型为 Whisper notimestamps，不支持 tags/summary/时间码，不伪造' }),
  'campplus-zh-en': Object.freeze({ verified: true, at: '2026-12-19', evidence: '_work/P76/s4/logs/smoke-campplus.log', note: '仅 onnxruntime 加载+合成特征推理探活（输入 x[-1,-1,80]→embedding[1,192]，0.67s）；未验说话人识别准确度，不作为分人能力开放' }),
});

function firstExisting(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return '';
}

function isFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}
function isDir(p) {
  try { return Boolean(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

/** 解析外部依赖路径（都可用环境变量覆盖，便于测试/换机）。 */
export function resolveAudioPaths({ repoRoot = '', env = process.env } = {}) {
  const e = env || {};
  const root = path.resolve(String(repoRoot || path.join(HERE, '..', '..', '..', '..')));
  const workspaceRoot = path.resolve(String(e.GENZAI_WORKSPACE_ROOT || path.dirname(root)));
  const modelsRoot = path.resolve(String(e.GENZAI_AUDIO_MODELS_ROOT || DEFAULT_MODELS_ROOT));
  const mirliData = path.join(modelsRoot, 'mirli-data', 'models', 'audiocpp');
  const altModels = path.join(modelsRoot, 'audiocpp');
  const asrModel = firstExisting([
    e.GENZAI_AUDIO_ASR_MODEL,
    path.join(mirliData, 'Fun-ASR-Nano-2512-GGUF', 'fun-asr-nano-2512-q8_0.gguf'),
    path.join(altModels, 'Fun-ASR-Nano-2512-GGUF', 'fun-asr-nano-2512-q8_0.gguf'),
  ]);
  const vadModel = firstExisting([
    e.GENZAI_AUDIO_VAD_MODEL,
    path.join(mirliData, 'FireRedVAD-GGUF', 'firered-vad-f32.gguf'),
    path.join(altModels, 'FireRedVAD-GGUF', 'firered-vad-f32.gguf'),
  ]);
  const sepModel = firstExisting([
    e.GENZAI_AUDIO_SEP_MODEL,
    path.join(mirliData, 'Mel-Band-RoFormer-GGUF', 'mel-band-roformer-q8_0.gguf'),
    path.join(altModels, 'Mel-Band-RoFormer-GGUF', 'mel-band-roformer-q8_0.gguf'),
  ]);
  const mossDir = path.resolve(String(e.GENZAI_AUDIO_MOSS_DIR || path.join(modelsRoot, 'asr', 'moss-transcribe-diarize')));
  const heartDir = path.resolve(String(e.GENZAI_AUDIO_HEART_DIR || path.join(modelsRoot, 'music', 'hearttranscriptor')));
  const campplusModel = firstExisting([
    e.GENZAI_AUDIO_CAMPP_MODEL,
    path.join(modelsRoot, 'speaker', 'campplus-zh-en', '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx'),
  ]);
  const venvPython = String(e.GENZAI_AUDIO_VENV_PYTHON || path.join(workspaceRoot, '_work', 'P76', 's4', 'venv', 'Scripts', 'python.exe'));
  // P80-S5：MOSS 的 remote code 需要较新的 transformers；不升级全局/P76 venv，只把一个隔离目录放进侧车的 PYTHONPATH。
  // 默认候选（耐久位置，和模型同盘）：env 没设且目录存在就自动用，DSH 重启后不需要额外环境变量；env 显式设置永远优先。
  const durableSidecarPy = path.join(modelsRoot, 'pydeps', 'moss-transformers-5.6');
  const sidecarPythonPathRaw = String(e.GENZAI_AUDIO_SIDECAR_PYTHONPATH || (isDir(durableSidecarPy) ? durableSidecarPy : '')).trim();
  const ffmpeg = String(e.GENZAI_FFMPEG || '<本机路径>');
  const ffprobe = String(e.GENZAI_FFPROBE || '<本机路径>');
  return {
    repoRoot: root, workspaceRoot, modelsRoot,
    cliPath: String(e.GENZAI_AUDIOCPP_CLI || DEFAULT_CLI),
    asrModel, vadModel, sepModel,
    mossDir, heartDir, campplusModel, venvPython,
    sidecarPythonPath: sidecarPythonPathRaw ? path.resolve(sidecarPythonPathRaw) : '',
    ffmpeg, ffprobe,
    mirliUrl: String(e.GENZAI_MIRLI_URL || DEFAULT_MIRLI_URL).replace(/\/+$/, ''),
    // HF 动态模块缓存只写工作区外 _work/P76/s4（不写用户主目录 ~/.cache，避免权限/污染）
    hfCacheDir: path.resolve(String(e.GENZAI_AUDIO_HF_CACHE || path.join(workspaceRoot, '_work', 'P76', 's4', 'hf-cache'))),
    backend: String(e.GENZAI_AUDIOCPP_BACKEND || 'vulkan'),
    threads: Math.max(1, Math.min(32, Number(e.GENZAI_AUDIOCPP_THREADS) || 4)),
    sidecarDir: SIDECAR_DIR,
    // 内核单任务默认 120s 截止；本地默认留出余量（110s）让适配器自己先超时并中止子进程，避免任务超时后残留进程。
    asrTimeoutMs: Math.max(1000, Number(e.GENZAI_AUDIO_ASR_TIMEOUT_MS) || 110000),
    sepTimeoutMs: Math.max(1000, Number(e.GENZAI_AUDIO_SEP_TIMEOUT_MS) || 110000),
    extractTimeoutMs: Math.max(1000, Number(e.GENZAI_AUDIO_EXTRACT_TIMEOUT_MS) || 60000),
    sidecarTimeoutMs: Math.max(1000, Number(e.GENZAI_AUDIO_SIDECAR_TIMEOUT_MS) || 110000),
    maxBytes: Math.max(1024 * 1024, Number(e.GENZAI_AUDIO_MAX_BYTES) || DEFAULT_MAX_MEDIA_BYTES),
  };
}

function sanitizeLogLine(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/(api[_-]?key|authorization|token|secret)\s*[:=]\s*\S+/gi, '$1=[已隐藏]').slice(0, 300);
}

/**
 * 跑一个子进程：无 shell、不继承 stdin、输出有上限、超时/取消杀进程、原始 stderr 不直接外抛。
 * @returns {Promise<{ok:boolean, exitCode:number|null, stdout:string, stderr:string, elapsedMs:number, code?:string, timedOut?:boolean, aborted?:boolean, spawnError?:boolean}>}
 */
export function runProcess(file, args = [], { timeoutMs = 180000, signal = null, env = process.env, cwd = undefined, maxOutput = MAX_CLI_TEXT_OUTPUT, windowsHide = true } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (signal && onAbort) signal.removeEventListener('abort', onAbort); } catch {}
      resolve({ elapsedMs: Date.now() - started, stdout, stderr, ...value });
    };
    const kill = () => {
      try { if (child && child.pid) child.kill('SIGKILL'); } catch {}
      try {
        if (process.platform === 'win32' && child && child.pid) {
          const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
          k.on('error', () => {});
        }
      } catch {}
    };
    const onAbort = () => { kill(); finish({ ok: false, exitCode: null, code: 'AUDIO_CANCELLED', aborted: true }); };
    if (signal?.aborted) { onAbort(); return; }
    try {
      child = spawn(file, args.map(String), { cwd, env, windowsHide, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ ok: false, exitCode: null, code: 'AUDIO_SPAWN', spawnError: true, errorName: String(error?.name || '') });
      return;
    }
    child.stdout?.on('data', (chunk) => { if (stdout.length < maxOutput) stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { if (stderr.length < maxOutput) stderr += chunk.toString('utf8'); });
    child.once('error', (error) => { finish({ ok: false, exitCode: null, code: 'AUDIO_SPAWN', spawnError: true, errorName: String(error?.name || '') }); });
    child.once('close', (exitCode) => { finish({ ok: exitCode === 0, exitCode }); });
    timer = setTimeout(() => { kill(); finish({ ok: false, exitCode: null, code: 'AUDIO_TIMEOUT', timedOut: true }); }, Math.max(50, Number(timeoutMs) || 1000));
    try { signal?.addEventListener('abort', onAbort, { once: true }); } catch {}
  });
}

function mapRunFailure(r, what, whatHint) {
  if (r?.aborted || r?.code === 'AUDIO_CANCELLED') return domainError('CAPABILITY_CANCELLED', `${what}已取消`, '');
  if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') return domainError('CAPABILITY_TIMEOUT', `${what}超时`, '可换更短的片段或稍后重试；超时不会自动重试');
  if (r?.spawnError || r?.code === 'AUDIO_SPAWN') return domainError('CAPABILITY_UNAVAILABLE', `${what}无法启动（依赖程序不存在或不可执行）`, whatHint || '请主人检查本地听音依赖路径');
  return domainError('CAPABILITY_PROVIDER_ERROR', `${what}失败（退出码 ${r?.exitCode ?? '未知'}）`, whatHint || '可在听音页查看本地栈状态；原始错误已脱敏');
}

/** 只读探测本地 Mirli 工作台（只 GET /api/health，不启动/不结束服务、不调用模型）。 */
export async function probeMirli({ url = DEFAULT_MIRLI_URL, timeoutMs = 900, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return { reachable: false, url: '', version: '', device: '', gpu: '' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(100, Number(timeoutMs) || 900));
  try {
    const res = await fetchImpl(`${String(url).replace(/\/+$/, '')}/api/health`, { method: 'GET', signal: ctl.signal, redirect: 'manual' });
    if (!res.ok) return { reachable: false, url: String(url), version: '', device: '', gpu: '' };
    const body = await res.json();
    return {
      reachable: body?.status === 'ok', url: String(url), version: String(body?.version || ''),
      device: String(body?.device || ''), gpu: String(body?.gpu_name || ''),
      loadedModel: body?.loaded_model ? String(body.loaded_model) : null, queueLength: Number(body?.queue_length) || 0,
    };
  } catch {
    return { reachable: false, url: String(url), version: '', device: '', gpu: '' };
  } finally { clearTimeout(timer); }
}

/** ffprobe 读时长（毫秒）；失败返回 0（不编造）。 */
export async function probeDurationMs(file, { paths = resolveAudioPaths(), run = runProcess, timeoutMs = 15000 } = {}) {
  if (!isFile(paths.ffprobe)) return 0;
  const r = await run(paths.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { timeoutMs, maxOutput: 4096 });
  if (!r.ok) return 0;
  const sec = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
}

/** ffmpeg 抽音轨为 wav（16k 单声道用于 VAD/ASR；44.1k 立体声用于分离）。返回输出路径与时长。 */
export async function extractWav({ srcPath, outPath, ffmpeg = '', sampleRate = 16000, channels = 1, timeoutMs = 60000, signal = null, run = runProcess } = {}) {
  if (!isFile(ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '没有可用的 ffmpeg，无法抽取音轨', '在听音页查看本地栈状态；检查 GENZAI_FFMPEG 或安装 ffmpeg');
  if (!isFile(srcPath)) throw domainError('CAPABILITY_MEDIA_INVALID', '输入文件不存在或不可读');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', srcPath, '-vn', '-map', '0:a:0', '-ac', String(channels), '-ar', String(sampleRate), '-c:a', 'pcm_s16le', outPath];
  const r = await run(ffmpeg, args, { timeoutMs, signal, maxOutput: 65536 });
  if (!r.ok) {
    if (r?.aborted || r?.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '音轨抽取已取消');
    if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '音轨抽取超时');
    if (r?.spawnError) throw domainError('CAPABILITY_UNAVAILABLE', 'ffmpeg 无法启动');
    const tail = sanitizeLogLine(r.stderr).toLowerCase();
    const noAudio = /does not contain any stream|matches no streams|output file.*does not contain|invalid data found|no such stream|stream map/.test(tail);
    if (noAudio) throw domainError('CAPABILITY_MEDIA_INVALID', '文件没有可抽取的音轨或格式损坏', '视频需要带音轨；换受控的音频/视频文件');
    throw domainError('CAPABILITY_PROVIDER_ERROR', `音轨抽取失败（退出码 ${r.exitCode ?? '未知'}）`, '检查文件格式或换一个受控音频/视频');
  }
  if (!isFile(outPath) || fs.statSync(outPath).size <= 44) throw domainError('CAPABILITY_MEDIA_INVALID', '文件没有可用音轨（抽出为空）', '换带音轨的受控文件');
  return { ok: true, outPath };
}

/** 将受控 MediaInput 解析到本地文件（不复制），并给出媒体信息。 */
export function resolveInput({ input, dataHome, workspaceRoot, paths, env }) {
  const resolved = resolveControlledMedia({ input, dataHome, workspaceRoot, maxBytes: paths?.maxBytes ?? DEFAULT_MAX_MEDIA_BYTES, env });
  if (!resolved.ok) throw resolved.error;
  return resolved;
}

function parseVadSegments(stdout) {
  const m = /^speech_segments=(\[.*\])\s*$/m.exec(String(stdout || ''));
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1]);
    if (!Array.isArray(arr)) return null;
    return arr.filter((x) => x && Number.isFinite(Number(x.start_sample)) && Number.isFinite(Number(x.end_sample)));
  } catch { return null; }
}

/**
 * 跑 Fun-ASR-Nano 转写一个已经抽好的 16k 单声道 wav。
 * @returns {{ok:true, text:string, language?:string, segments?:Array, source:object}|never}
 */
export async function transcribeWav({ wavPath, workDir, language = '', paths, run = runProcess, signal = null, timeoutMs = 0, vadFirst = true, log = () => {} } = {}) {
  const lang = String(language || 'auto').toLowerCase();
  const supported = ['auto', 'zh', 'en', 'ja'];
  if (!supported.includes(lang)) throw domainError('CAPABILITY_INVALID_ARGS', `Fun-ASR-Nano 不支持语言 ${language}`, `可选：${supported.join('/')}（也可省略 = auto）`, { field: 'language' });
  if (!isFile(paths.cliPath)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地听音引擎 audiocpp_cli 未安装', '请主人检查 audiocpp 路径；当前可用云端/旧栈另见听音页');
  if (!isFile(paths.asrModel)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地转写模型 Fun-ASR-Nano 未安装', '模型权重不在本机；不自动下载');
  if (!isFile(wavPath)) throw domainError('CAPABILITY_MEDIA_INVALID', '抽出的音频不存在');
  const env = { ...process.env, GGML_VK_VISIBLE_DEVICES: process.env.GGML_VK_VISIBLE_DEVICES || '1' };
  const baseArgs = ['--backend', paths.backend, '--threads', String(paths.threads)];
  const source = { engine: 'audio.cpp', model: 'fun-asr-nano-2512', family: 'fun_asr_nano' };
  if (vadFirst && isFile(paths.vadModel)) {
    const vadOut = path.join(workDir, 'vad.json');
    const vr = await run(paths.cliPath, ['--task', 'vad', '--family', 'firered_vad', '--model', paths.vadModel, ...baseArgs, '--audio', wavPath, '--vad-chunks-out', vadOut], { timeoutMs: Math.min(45000, timeoutMs || 45000), signal, env, maxOutput: 262144 });
    if (vr.ok) {
      const segs = parseVadSegments(vr.stdout);
      if (Array.isArray(segs)) {
        source.vad = 'fired_vad';
        if (segs.length === 0) {
          log('[hear] VAD 未检测到语音，跳过 ASR');
          return { ok: true, text: '', segments: [], source: { ...source, vadResult: 'no_speech' } };
        }
      }
    }
    // VAD 失败/超时不阻断转写（只记在 source，不带原始 stderr）
  }
  fs.mkdirSync(workDir, { recursive: true });
  const textOut = path.join(workDir, 'asr-text.txt');
  const args = ['--task', 'asr', '--family', 'fun_asr_nano', '--model', paths.asrModel, ...baseArgs, '--audio', wavPath, '--text-out', textOut];
  if (lang !== 'auto') args.push('--language', lang);
  const r = await run(paths.cliPath, args, { timeoutMs: Number(timeoutMs) || paths.asrTimeoutMs, signal, env, maxOutput: 262144 });
  if (!r.ok) {
    if (r?.aborted || r?.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '本地转写已取消');
    if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '本地转写超时', '可截短音频或检查显卡后重试；超时不会自动重试');
    if (r?.spawnError || r?.code === 'AUDIO_SPAWN') throw domainError('CAPABILITY_UNAVAILABLE', '本地听音引擎无法启动', '请主人检查 audiocpp_cli 与显卡驱动');
    throw domainError('CAPABILITY_PROVIDER_ERROR', `本地转写失败（退出码 ${r.exitCode ?? '未知'}）`, '可稍后重试或看本地听音状态；原始输出已脱敏');
  }
  let text = '';
  try { text = fs.readFileSync(textOut, 'utf8').replace(/^\uFEFF/, '').trim(); } catch { text = ''; }
  if (!text) {
    // 个别输出可能只在 stdout；只在确有 text_output= 时取，不把加载日志当正文。
    const m = /^text_output=(.*)$/m.exec(String(r.stdout || ''));
    if (m) text = m[1].trim();
  }
  const result = { ok: true, text, segments: [], source };
  if (lang !== 'auto') result.language = lang;
  return result;
}

/** 端到端本地转写（受控输入 → 临时 16k wav → VAD+ASR），不落产物文件（结果只回文本）。 */
export async function transcribeFile({ input, dataHome, workspaceRoot, language = '', paths = resolveAudioPaths(), run = runProcess, signal = null, log = () => {}, timeoutMs = 0, vadFirst = true } = {}) {
  const media = resolveInput({ input, dataHome, workspaceRoot, paths });
  const st = safeStat(media.absPath);
  if (!isFile(paths.ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '没有可用的 ffmpeg，无法处理音轨', '请主人检查 ffmpeg 路径');
  return withTempDir({ prefix: 'genzai-hear-' }, async (dir) => {
    const wavPath = path.join(dir, 'input16k.wav');
    const started = Date.now();
    await extractWav({ srcPath: media.absPath, outPath: wavPath, ffmpeg: paths.ffmpeg, sampleRate: 16000, channels: 1, timeoutMs: paths.extractTimeoutMs, signal, run });
    const durationMs = await probeDurationMs(wavPath, { paths, run });
    const asr = await transcribeWav({ wavPath, workDir: dir, language, paths, run, signal, timeoutMs, vadFirst, log });
    const source = {
      inputRef: media.sourceRef, durationMs, model: 'fun-asr-nano-2512', engine: 'audio.cpp', family: 'fun_asr_nano',
      ...(asr.source?.vad ? { vad: asr.source.vad } : {}),
      ...(asr.source?.vadResult ? { vadResult: asr.source.vadResult } : {}),
    };
    if (media.kind === 'video') {
      // 视频输入：抽出的音轨作为 MediaRef 落盘，结果带 extractedAudio。
      const extractedMediaId = storeArtifact({ dataHome, workspaceRoot, srcPath: wavPath, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs, provenance: { adapter: 'local.audiocpp.asr', model: 'fun-asr-nano-2512', taskId: '' } });
      source.extractedAudio = extractedMediaId;
    }
    log(`[hear] transcribe done in ${Date.now() - started}ms`);
    return {
      ok: true, text: asr.text, ...(asr.language ? { language: asr.language } : {}), segments: [], source,
      _meta: { elapsedMs: Date.now() - started, model: 'fun-asr-nano-2512', adapter: 'local.audiocpp.asr', durationMs, bytes: st.bytes },
    };
  });
}

function safeStat(p) { try { return fs.statSync(p); } catch { return null; } }

/** 端到端本地人声/伴奏分离：受控输入 → 16k? 44.1k stereo → Mel-Band RoFormer → 产物 MediaRef。 */
export async function separateFile({ input, dataHome, workspaceRoot, paths = resolveAudioPaths(), run = runProcess, signal = null, taskId = '', now = Date.now, log = () => {} } = {}) {
  const media = resolveInput({ input, dataHome, workspaceRoot, paths });
  if (!isFile(paths.cliPath)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地分离引擎 audiocpp_cli 未安装');
  if (!isFile(paths.sepModel)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地分离模型 Mel-Band RoFormer 未安装', '不自动下载权重；可在听音页查看状态');
  if (!isFile(paths.ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '没有可用的 ffmpeg，无法准备 44.1kHz 立体声输入');
  return withTempDir({ prefix: 'genzai-hear-sep-' }, async (dir) => {
    const started = Date.now();
    const in44 = path.join(dir, 'input44k.wav');
    await extractWav({ srcPath: media.absPath, outPath: in44, ffmpeg: paths.ffmpeg, sampleRate: 44100, channels: 2, timeoutMs: paths.extractTimeoutMs, signal, run });
    const durationMs = await probeDurationMs(in44, { paths, run });
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const env = { ...process.env, GGML_VK_VISIBLE_DEVICES: process.env.GGML_VK_VISIBLE_DEVICES || '1' };
    const args = ['--task', 'sep', '--family', 'mel_band_roformer', '--model', paths.sepModel, '--backend', paths.backend, '--threads', String(paths.threads), '--audio', in44, '--out-dir', outDir];
    const r = await run(paths.cliPath, args, { timeoutMs: paths.sepTimeoutMs, signal, env, maxOutput: 262144 });
    if (!r.ok) {
      if (r?.aborted || r?.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '本地分离已取消');
      if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '本地分离超时', '可截短音频后重试');
      if (r?.spawnError || r?.code === 'AUDIO_SPAWN') throw domainError('CAPABILITY_UNAVAILABLE', '本地分离引擎无法启动');
      throw domainError('CAPABILITY_PROVIDER_ERROR', `本地分离失败（退出码 ${r.exitCode ?? '未知'}）`, '检查输入音频（需可解码音轨）与本地听音状态');
    }
    const stems = [];
    for (const stem of ['vocals', 'instrumental']) {
      const f = path.join(outDir, `${stem}.wav`);
      if (!isFile(f)) continue;
      const ref = storeArtifact({ dataHome, workspaceRoot, srcPath: f, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs: durationMs || 0, provenance: { adapter: 'local.audiocpp.sep', model: 'mel-band-roformer', taskId }, prefix: stem, now });
      stems.push({ kind: stem, media: ref });
    }
    if (!stems.length) throw domainError('CAPABILITY_PROVIDER_ERROR', '分离未产生可用音轨（vocals/instrumental 都缺失）', '查看听音状态或换受控音频');
    log(`[hear] separate done in ${Date.now() - started}ms stems=${stems.length}`);
    return {
      ok: true,
      text: `已分离出 ${stems.map((s) => (s.kind === 'vocals' ? '人声' : '伴奏')).join('、')}（Mel-Band RoFormer，本地免费）。`,
      separations: stems,
      source: { inputRef: media.sourceRef, durationMs, model: 'mel-band-roformer', engine: 'audio.cpp', family: 'mel_band_roformer' },
      _meta: { elapsedMs: Date.now() - started, model: 'mel-band-roformer', adapter: 'local.audiocpp.sep', durationMs },
    };
  });
}

/** 抽音轨模式（mode=track）：不转写，只把视频/音频的音轨抽出为受控 MediaRef（16k 单声道 wav）。 */
export async function trackFile({ input, dataHome, workspaceRoot, paths = resolveAudioPaths(), run = runProcess, signal = null, taskId = '', now = Date.now } = {}) {
  const media = resolveInput({ input, dataHome, workspaceRoot, paths });
  if (!isFile(paths.ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '没有可用的 ffmpeg，无法抽取音轨', '请主人检查 ffmpeg 路径');
  return withTempDir({ prefix: 'genzai-hear-track-' }, async (dir) => {
    const started = Date.now();
    const wavPath = path.join(dir, 'track16k.wav');
    await extractWav({ srcPath: media.absPath, outPath: wavPath, ffmpeg: paths.ffmpeg, sampleRate: 16000, channels: 1, timeoutMs: paths.extractTimeoutMs, signal, run });
    const durationMs = await probeDurationMs(wavPath, { paths, run });
    const ref = storeArtifact({ dataHome, workspaceRoot, srcPath: wavPath, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs, provenance: { adapter: 'local.audiocpp.track', model: 'ffmpeg-pcm16k', taskId }, prefix: 'track', now });
    return {
      ok: true,
      text: `已抽取音轨（${durationMs ? `${(durationMs / 1000).toFixed(1)} 秒，` : ''}16kHz 单声道 WAV）。`,
      segments: [],
      source: { inputRef: media.sourceRef, durationMs, extractedAudio: ref, model: 'ffmpeg-pcm16k', engine: 'ffmpeg' },
      _meta: { elapsedMs: Date.now() - started, model: 'ffmpeg-pcm16k', adapter: 'local.audiocpp.track', durationMs },
    };
  });
}

/** 调用隔离 venv 里的 Python 侧车（仅本地、无网络）。 */
export async function runSidecar({ script, args = [], paths, run = runProcess, signal = null, timeoutMs = 0, env = process.env } = {}) {
  if (!isFile(paths.venvPython)) throw domainError('CAPABILITY_NOT_CONFIGURED', '隔离 Python 环境未安装（缺 venv）', '需要主人在工作区外 _work/P76/s4/venv 安装普通依赖；不会改动系统 Python');
  const file = path.join(paths.sidecarDir, script);
  if (!isFile(file)) throw domainError('CAPABILITY_NOT_CONFIGURED', '侧车脚本缺失', '升级/重装插件后重试');
  const hfHome = paths.hfCacheDir || path.join(os.tmpdir(), 'genzai-s4-hf-cache');
  try { fs.mkdirSync(hfHome, { recursive: true }); } catch { /* 由 Python 侧报错 */ }
  // 隔离 transformers（GENZAI_AUDIO_SIDECAR_PYTHONPATH）优先于 venv 自带版本；等价于只给本次子进程加 PYTHONPATH。
  const sidecarPyPath = [String(paths.sidecarPythonPath || '').trim(), String(env?.PYTHONPATH || '').trim()].filter(Boolean).join(path.delimiter);
  const r = await run(paths.venvPython, ['-X', 'utf8', file, ...args], {
    timeoutMs: Number(timeoutMs) || paths.sidecarTimeoutMs, signal,
    env: {
      ...env, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false',
      HF_HOME: hfHome, HF_MODULES_CACHE: path.join(hfHome, 'modules'), XDG_CACHE_HOME: path.join(hfHome, 'xdg'),
      ...(sidecarPyPath ? { PYTHONPATH: sidecarPyPath } : {}),
    },
    maxOutput: MAX_CLI_TEXT_OUTPUT,
  });
  if (!r.ok) {
    if (r?.aborted || r?.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '本地侧车已取消');
    if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '本地侧车超时', '可截短音频或降低最大输出长度后重试');
    if (r?.spawnError || r?.code === 'AUDIO_SPAWN') throw domainError('CAPABILITY_UNAVAILABLE', '隔离 Python 环境无法启动', '请主人检查隔离 venv');
    throw domainError('CAPABILITY_PROVIDER_ERROR', `本地侧车失败（退出码 ${r.exitCode ?? '未知'}）`, '见听音页本地侧车状态；原始输出已脱敏');
  }
  try { return JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}'); }
  catch { throw domainError('CAPABILITY_PROVIDER_ERROR', '本地侧车输出不可解析', '侧车可能未按约定输出 JSON'); }
}

/** MOSS-Transcribe-Diarize 分人转写（只有 VERIFICATION.verified 才放行）。 */
export async function diarizeFile({ input, dataHome, workspaceRoot, language = '', paths = resolveAudioPaths(), run = runProcess, signal = null, now = Date.now, taskId = '' } = {}) {
  const v = VERIFICATION['moss-transcribe-diarize'];
  if (!v?.verified) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地说话人分人（MOSS-Transcribe-Diarize）尚未验证可用', '本机已落盘权重但本轮未跑通/未验证；不冒充已支持，可先用转写模式（无说话人标签）');
  if (!isDir(paths.mossDir)) throw domainError('CAPABILITY_NOT_CONFIGURED', 'MOSS-Transcribe-Diarize 模型目录未安装');
  const media = resolveInput({ input, dataHome, workspaceRoot, paths });
  return withTempDir({ prefix: 'genzai-hear-diar-' }, async (dir) => {
    const started = Date.now();
    const wavPath = path.join(dir, 'input16k.wav');
    await extractWav({ srcPath: media.absPath, outPath: wavPath, ffmpeg: paths.ffmpeg, sampleRate: 16000, channels: 1, timeoutMs: paths.extractTimeoutMs, signal, run });
    const durationMs = await probeDurationMs(wavPath, { paths, run });
    const out = await runSidecar({ script: 'moss_diarize.py', args: ['--model', paths.mossDir, '--audio', wavPath, ...(language ? ['--language', language] : [])], paths, run, signal });
    if (!out || out.ok !== true || !Array.isArray(out.segments)) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地分人侧车未返回有效结果', '见听音页状态或稍后重试');
    const segments = out.segments.map((s) => ({ startMs: Number(s.startMs) || 0, endMs: Number(s.endMs) || 0, text: String(s.text || ''), ...(s.speaker ? { speaker: String(s.speaker) } : {}) }));
    const speakers = [];
    for (const seg of segments) {
      if (!seg.speaker) continue;
      let item = speakers.find((x) => x.id === seg.speaker);
      if (!item) { item = { id: seg.speaker, label: seg.speaker, segments: [] }; speakers.push(item); }
      item.segments.push({ startMs: seg.startMs, endMs: seg.endMs, text: seg.text });
    }
    return { ok: true, text: String(out.text || segments.map((s) => s.text).join('')), segments, speakers, source: { inputRef: media.sourceRef, durationMs, model: 'moss-transcribe-diarize', engine: 'transformers-sidecar' }, _meta: { elapsedMs: Date.now() - started, model: 'moss-transcribe-diarize', adapter: 'local.moss.diarize', durationMs } };
  });
}

/** HeartTranscriptor 音乐转写（只有 VERIFICATION.verified 才放行）。 */
export async function musicFile({ input, dataHome, workspaceRoot, paths = resolveAudioPaths(), run = runProcess, signal = null, now = Date.now, taskId = '', question = '' } = {}) {
  const v = VERIFICATION['hearttranscriptor'];
  if (!v?.verified) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地音乐转写（HeartTranscriptor）尚未验证可用', '本机已落盘权重但本轮未跑通/未验证；音乐理解可回退旧 home_music 深度听懂（Qwen2-Audio/CLAP），见听音页状态');
  if (!isDir(paths.heartDir)) throw domainError('CAPABILITY_NOT_CONFIGURED', 'HeartTranscriptor 模型目录未安装');
  const media = resolveInput({ input, dataHome, workspaceRoot, paths });
  return withTempDir({ prefix: 'genzai-hear-music-' }, async (dir) => {
    const started = Date.now();
    const wavPath = path.join(dir, 'input16k.wav');
    await extractWav({ srcPath: media.absPath, outPath: wavPath, ffmpeg: paths.ffmpeg, sampleRate: 16000, channels: 1, timeoutMs: paths.extractTimeoutMs, signal, run });
    const durationMs = await probeDurationMs(wavPath, { paths, run });
    const out = await runSidecar({ script: 'music_heart.py', args: ['--model', paths.heartDir, '--audio', wavPath], paths, run, signal });
    if (!out || out.ok !== true) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地音乐转写侧车未返回有效结果');
    const music = {};
    if (typeof out.lyrics === 'string') music.lyrics = out.lyrics;
    if (Array.isArray(out.tags)) music.tags = out.tags.map(String);
    if (Array.isArray(out.segments)) music.segments = out.segments;
    if (typeof out.summary === 'string' && out.summary.trim()) music.summary = out.summary;
    if (!Object.keys(music).length) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地音乐转写未返回歌词/标签/分段');
    return { ok: true, text: String(out.lyrics || ''), music, segments: Array.isArray(out.segments) ? out.segments : [], source: { inputRef: media.sourceRef, durationMs, model: 'hearttranscriptor', engine: 'transformers-sidecar' }, _meta: { elapsedMs: Date.now() - started, model: 'hearttranscriptor', adapter: 'local.hearttranscriptor.music', durationMs } };
  });
}

let depsCache = null;

/** 检查隔离 venv 的普通依赖（导入 torch/transformers/onnxruntime/soundfile）；只读、不装包。 */
export async function probeSidecarDeps({ paths, run = runProcess, force = false } = {}) {
  const key = paths?.venvPython || '';
  if (!force && depsCache && depsCache.key === key && Date.now() - depsCache.at < 60000) return depsCache.value;
  let value = { python: isFile(paths.venvPython), torch: false, transformers: false, onnxruntime: false, soundfile: false, ready: false, detail: '', transformersVersion: '', torchCompilableCheck: null };
  if (value.python) {
    // P80-S5：顺带确认侧车实际用到的 transformers 是否带 torch_compilable_check（MOSS remote code 需要它）。
    // 走与侧车相同的 PYTHONPATH，所以隔离目录装没装、版本够不够，健康里能直接看出来。
    const probeCode = [
      'import importlib.util as u, json',
      'd = {k: bool(u.find_spec(k)) for k in ["torch","transformers","onnxruntime","soundfile"]}',
      'try:',
      '    import transformers, transformers.utils as tu',
      '    d["transformersVersion"] = transformers.__version__',
      '    d["torchCompilableCheck"] = hasattr(tu, "torch_compilable_check")',
      'except Exception:',
      '    d["transformersVersion"] = ""',
      '    d["torchCompilableCheck"] = False',
      'print(json.dumps(d))',
    ].join('\n');
    const sidecarPyPath = [String(paths.sidecarPythonPath || '').trim(), String(process.env.PYTHONPATH || '').trim()].filter(Boolean).join(path.delimiter);
    const r = await run(paths.venvPython, ['-c', probeCode], {
      timeoutMs: 20000, maxOutput: 4096,
      ...(sidecarPyPath ? { env: { ...process.env, PYTHONPATH: sidecarPyPath } } : {}),
    });
    if (r.ok) {
      try {
        const d = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
        value = {
          ...value,
          torch: d.torch === true, transformers: d.transformers === true, onnxruntime: d.onnxruntime === true, soundfile: d.soundfile === true,
          transformersVersion: String(d.transformersVersion || ''),
          torchCompilableCheck: typeof d.torchCompilableCheck === 'boolean' ? d.torchCompilableCheck : null,
        };
      } catch { /* 保持 false */ }
    } else value.detail = r.timedOut ? 'timeout' : 'probe_failed';
  }
  // torch/transformers/soundfile 是 MOSS / HeartTranscriptor 侧车的依赖；onnxruntime 只给 CAM++ 探活用，不互相阻断。
  value.ready = value.python && value.torch && value.transformers && value.soundfile;
  depsCache = { key, at: Date.now(), value };
  return value;
}

/**
 * 只读本地听音栈状态（页面/能力 list 用）：真实文件/依赖存在性 + 本轮验证标记；不运行任何模型、不启动服务。
 */
export async function readAudioStackStatus({ repoRoot = '', env = process.env, paths = resolveAudioPaths({ repoRoot, env }), run = runProcess, probeDeps = probeSidecarDeps, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const check = (ok, verified, missingHint, unverifiedHint) => {
    if (!ok) return { state: 'unconfigured', verified: verified === true, reason: missingHint };
    if (verified !== true) return { state: 'unconfigured', verified: false, reason: unverifiedHint };
    return { state: 'ready', verified: true, reason: '' };
  };
  const dirHasFiles = (dir, names) => isDir(dir) && names.every((n) => fs.existsSync(path.join(dir, n)));
  const [mirli, deps] = await Promise.all([
    probeMirli({ url: paths.mirliUrl, fetchImpl }),
    probeDeps({ paths, run }),
  ]);
  const cliOk = isFile(paths.cliPath);
  const ffmpegOk = isFile(paths.ffmpeg) && isFile(paths.ffprobe);
  const asrV = VERIFICATION['fun-asr-nano-2512'];
  const vadV = VERIFICATION['firered-vad-f32'];
  const sepV = VERIFICATION['mel-band-roformer'];
  const mossOk = dirHasFiles(paths.mossDir, ['config.json', 'model.safetensors.index.json', 'modeling_moss_transcribe_diarize.py']) && isFile(path.join(paths.mossDir, 'model-00000-of-00001.safetensors'));
  const heartOk = dirHasFiles(paths.heartDir, ['config.json', 'model.safetensors', 'tokenizer.json']);
  const camOk = isFile(paths.campplusModel);
  const sidecarReady = deps.ready === true;
  // MOSS remote code 需要 transformers.utils.torch_compilable_check；探针未知（旧注入/fake）时按「不阻断」处理，保持向后兼容。
  const mossTfOk = deps.torchCompilableCheck !== false;
  const mossReady = mossOk && sidecarReady && mossTfOk;
  const onnxReady = sidecarReady && deps.onnxruntime === true;
  const models = {
    asr: {
      id: 'fun-asr-nano-2512', label: 'Fun-ASR-Nano-2512（本地转写）', engine: 'audio.cpp CLI', runtime: 'audiocpp_cli + Vulkan', free: true,
      installed: cliOk && isFile(paths.asrModel) && ffmpegOk, ...check(cliOk && isFile(paths.asrModel) && ffmpegOk, asrV.verified, cliOk ? 'Fun-ASR-Nano 权重缺失；不自动下载' : 'audiocpp_cli 未安装', '模型尚未真机验证'), verifiedAt: asrV.at || '', capabilities: ['transcribe', 'auto'],
      file: fs.existsSync(paths.asrModel) ? path.basename(paths.asrModel) : '', sizeMb: isFile(paths.asrModel) ? Math.round(fs.statSync(paths.asrModel).size / 1048576) : 0,
    },
    vad: {
      id: 'firered-vad-f32', label: 'FireRedVAD（语音活动检测）', engine: 'audio.cpp CLI', runtime: 'audiocpp_cli + Vulkan', free: true,
      installed: cliOk && isFile(paths.vadModel), ...check(cliOk && isFile(paths.vadModel), vadV.verified, 'FireRedVAD 权重缺失', 'VAD 尚未真机验证'), verifiedAt: vadV.at || '', capabilities: ['vad'],
    },
    sep: {
      id: 'mel-band-roformer', label: 'Mel-Band RoFormer（人声/伴奏分离）', engine: 'audio.cpp CLI', runtime: 'audiocpp_cli + Vulkan', free: true,
      installed: cliOk && isFile(paths.sepModel) && ffmpegOk, ...check(cliOk && isFile(paths.sepModel) && ffmpegOk, sepV.verified, cliOk ? 'Mel-Band RoFormer 权重缺失' : 'audiocpp_cli 未安装', '分离模型尚未真机验证'), verifiedAt: sepV.at || '', capabilities: ['separate'], license: 'MIT（HF 仓库元数据，无 LICENSE 文件；B 类登记）',
    },
    diarize: {
      id: 'moss-transcribe-diarize', label: 'MOSS-Transcribe-Diarize（分人转写）', engine: 'transformers 隔离侧车', runtime: '隔离 venv (torch/transformers) · 本地', free: true,
      installed: mossReady,
      ...check(
        mossReady,
        VERIFICATION['moss-transcribe-diarize'].verified,
        !mossOk
          ? 'MOSS 权重目录不完整'
          : (!sidecarReady
            ? '隔离 venv 普通依赖缺失（torch/transformers/soundfile）'
            : '隔离 venv 的 transformers 版本过旧（缺 torch_compilable_check）；把 transformers>=5.6 装到隔离目录并设到 GENZAI_AUDIO_SIDECAR_PYTHONPATH'),
        VERIFICATION['moss-transcribe-diarize'].verified ? '' : '本轮真机冒烟未通过/未验证，不报可用',
      ),
      verifiedAt: VERIFICATION['moss-transcribe-diarize'].at || '',
      capabilities: ['diarize'],
      transformersVersion: deps.transformersVersion || '',
      dependencyDetail: deps.detail || '',
    },
    music: {
      id: 'hearttranscriptor', label: 'HeartTranscriptor（音乐歌词/分段转写）', engine: 'transformers 隔离侧车', runtime: '隔离 venv (torch/transformers) · 本地', free: true,
      installed: heartOk && sidecarReady, ...check(heartOk && sidecarReady, VERIFICATION['hearttranscriptor'].verified, !heartOk ? 'HeartTranscriptor 权重目录不完整' : '隔离 venv 普通依赖缺失（torch/transformers/soundfile）', VERIFICATION['hearttranscriptor'].verified ? '' : '本轮真机冒烟未通过/未验证，不报可用'), verifiedAt: VERIFICATION['hearttranscriptor'].at || '', capabilities: ['music'],
    },
    speaker: {
      id: 'campplus-zh-en', label: 'CAM++ 声纹（zh-en）', engine: 'onnxruntime 隔离侧车', runtime: '隔离 venv (onnxruntime) · 本地', free: true,
      installed: camOk && onnxReady, ...check(camOk && onnxReady, VERIFICATION['campplus-zh-en'].verified, !camOk ? 'CAM++ 模型缺失' : '隔离 venv 普通依赖缺失（onnxruntime）', VERIFICATION['campplus-zh-en'].verified ? '' : '本轮只验证依赖/推理可用性，未作为独立分人能力开放'), verifiedAt: VERIFICATION['campplus-zh-en'].at || '', capabilities: ['embedding'],
    },
  };
  return {
    schemaVersion: 1, kind: 'local-audio-stack', checkedAt: new Date(now()).toISOString(),
    paths: { cli: cliOk, ffmpeg: ffmpegOk, modelsRootPresent: isDir(paths.modelsRoot), venvPresent: deps.python },
    deps: { ready: sidecarReady, torch: deps.torch === true, transformers: deps.transformers === true, onnxruntime: deps.onnxruntime === true, soundfile: deps.soundfile === true },
    mirli: { ...mirli, role: '工作台/语音合成与分离服务（只读探活；听音转写不依赖其 HTTP 模型目录）' },
    models,
    defaultModel: models.asr.state === 'ready' ? 'fun-asr-nano-2512' : null,
    summary: {
      transcribe: models.asr.state === 'ready' ? 'ready' : models.asr.state,
      track: ffmpegOk ? 'ready' : 'unconfigured',
      separate: models.sep.state === 'ready' ? 'ready' : models.sep.state,
      diarize: models.diarize.state === 'ready' ? 'ready' : models.diarize.state,
      music: models.music.state === 'ready' ? 'ready' : models.music.state,
    },
    notes: [
      '本地优先、0 元；不访问外网、不上传媒体。',
      'Fun-ASR-Nano 只输出整段文本，不提供本机时间码/分段（未强行编造 segments）。',
      '说话人分人（MOSS）与音乐转写（HeartTranscriptor）仅在真机冒烟通过后才报 ready；未通过时可用旧栈（SenseVoice/Qwen2-Audio）回退。',
      '.silk 微信语音当前没有可用解码器，会被明确拒绝并提示先转码。',
    ],
  };
}

export { mimeForExt, writeJsonAtomic, withTempDir };
