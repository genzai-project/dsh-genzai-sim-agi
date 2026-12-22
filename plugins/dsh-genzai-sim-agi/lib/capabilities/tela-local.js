/**
 * @file lib/capabilities/tela-local.js
 * @role P80-S3 Tela H3 本地视频运行器：路径/环境、参数构造、直接 spawn（不拼 PowerShell）、脱敏、
 *       结束自有进程树、统一错误码、ffprobe 校验、产物落 <DATA_HOME>/capabilities/media + 统一 MediaRef。
 * @exports TELA_ADAPTER_ID, TELA_MODEL_ID, TELA_DEFAULT_*, TELA_ERROR_CODES, telaError,
 *          resolveTelaPaths, checkTelaFiles, buildTelaEnv, normalizeTelaSize, framesForSeconds,
 *          normalizeTelaSeconds, buildRenderArgs, sanitizeTelaOutput, killProcessTree,
 *          parseTelaDoctorJson, runTelaDoctor, probeTelaHealth, runTelaRender, createTelaVideoEngine
 * @note 只读已装权重：不下载、不启动 Studio/serve、不杀用户进程；一次 render 一个自有子进程，
 *       取消/超时只结束这棵自有进程树。stdout/stderr 有大量进度行，只取尾部做脱敏诊断。
 *       所有外部依赖（spawn/ffprobe/时钟）可注入，离线测试不碰真实 Tela/GPU/网络。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { storeArtifact } from './audio-media.js';

export const TELA_ADAPTER_ID = 'local.tela.h3';
export const TELA_MODEL_ID = 'tela-h3-fl2va';
export const TELA_DEFAULT_EXE = '<本机路径>';
export const TELA_DEFAULT_MODELS_DIR = '<本机路径>';
export const TELA_DEFAULT_CACHE_DIR = '<本机路径>';
export const TELA_DEFAULT_SPILL_DIR = '<本机路径>';
export const TELA_DEFAULT_SIZE = '640x384';
export const TELA_DEFAULT_FRAMES = 39;
export const TELA_DEFAULT_SECONDS = 2;
export const TELA_FPS = 24;
export const TELA_MIN_SECONDS = 1;
export const TELA_MAX_SECONDS = 8;
export const TELA_MAX_FRAMES = 17 * 11 + 5; // 192 = 8s × 24fps
export const TELA_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const TELA_DOCTOR_TIMEOUT_MS = 20000;
export const TELA_HEALTH_CACHE_MS = 30000;
export const TELA_VRAM_BUDGET = '8gb';

export const TELA_CHECKPOINT = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors';
export const TELA_LORA = 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors:1.0';
export const TELA_QUANT_DIT = 'dit=int8';
export const TELA_QUANT_VAE = 'vae-video-dec=int8';

/** 5 个必需权重（相对 TELA_MODELS）。 */
export const TELA_WEIGHT_FILES = Object.freeze([
  'diffusion_models\\minimax_h3_fl2va_pruned_int8_convrot.safetensors',
  'text_encoders\\qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  'vae\\minimax_h3_video_vae_int8_convrot.safetensors',
  'vae\\minimax_h3_audio_vae_fp32.safetensors',
  'loras\\minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
]);

export const TELA_ERROR_CODES = Object.freeze({
  NOT_CONFIGURED: 'TELA_NOT_CONFIGURED',
  UNAVAILABLE: 'TELA_UNAVAILABLE',
  OOM: 'TELA_OOM',
  TIMEOUT: 'TELA_TIMEOUT',
  BAD_OUTPUT: 'TELA_BAD_OUTPUT',
  CANCELLED: 'TELA_CANCELLED',
  INVALID_ARGS: 'TELA_INVALID_ARGS',
  MEDIA_INVALID: 'TELA_MEDIA_INVALID',
  INTERNAL: 'TELA_INTERNAL',
});

export function telaError(code, message, hint = '', extra = {}) {
  const error = new Error(String(message || code).slice(0, 240));
  error.__capability = true;
  error.code = String(code || TELA_ERROR_CODES.INTERNAL);
  if (hint) error.hint = String(hint).slice(0, 240);
  Object.assign(error, extra);
  return error;
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function existsOnPath(name, env = process.env) {
  const exe = process.platform === 'win32' && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    if (isFile(candidate)) return candidate;
  }
  return '';
}

function defaultFfprobe(env = process.env) {
  const explicit = String(env.FFPROBE || '').trim();
  if (explicit && isFile(explicit)) return explicit;
  const onPath = existsOnPath('ffprobe', env);
  if (onPath) return onPath;
  const candidates = [
    '<本机路径>',
    '<本机路径>',
    path.join(process.cwd(), 'bin', 'ffprobe.exe'),
  ];
  return candidates.find(isFile) || '';
}

/**
 * 路径解析：显式参数 > 环境变量 > 本机默认。只解析，不启动、不下载。
 * @param {{env?:object,exe?:string,modelsDir?:string,cacheDir?:string,spillDir?:string,ffprobe?:string}} [options]
 */
export function resolveTelaPaths(options = {}) {
  const env = options.env || process.env;
  const exe = String(options.exe || env.TELA_EXE || TELA_DEFAULT_EXE);
  const modelsDir = String(options.modelsDir || env.TELA_MODELS || TELA_DEFAULT_MODELS_DIR);
  const cacheDir = String(options.cacheDir || env.TELA_CACHE || TELA_DEFAULT_CACHE_DIR);
  const spillDir = String(options.spillDir || env.TELA_SPILL_DIR || path.join(cacheDir, 'spill'));
  const ffprobe = String(options.ffprobe || env.FFPROBE || defaultFfprobe(env));
  return {
    exe: path.resolve(exe),
    modelsDir: path.resolve(modelsDir),
    cacheDir: path.resolve(cacheDir),
    spillDir: path.resolve(spillDir),
    ffprobe: ffprobe ? path.resolve(ffprobe) : '',
  };
}

/** 只读文件检查：exe + 5 个权重；返回缺项（不含绝对路径正文，只有文件名）。 */
export function checkTelaFiles(paths) {
  const missing = [];
  if (!isFile(paths?.exe)) missing.push('tela.exe');
  for (const rel of TELA_WEIGHT_FILES) {
    if (!isFile(path.join(String(paths?.modelsDir || ''), rel))) missing.push(path.basename(rel));
  }
  return { ok: missing.length === 0, missing };
}

/** Doctor/render 必需环境：TELA_MODELS + COMFYUI_MODELS=off + cache/spill/output。 */
export function buildTelaEnv({ baseEnv = process.env, paths, outputDir = '' } = {}) {
  const env = { ...(baseEnv || {}) };
  env.TELA_MODELS = String(paths?.modelsDir || TELA_DEFAULT_MODELS_DIR);
  env.COMFYUI_MODELS = 'off';
  env.TELA_CACHE = String(paths?.cacheDir || TELA_DEFAULT_CACHE_DIR);
  env.TELA_SPILL_DIR = String(paths?.spillDir || TELA_DEFAULT_SPILL_DIR);
  if (outputDir) env.TELA_OUTPUT_DIR = String(outputDir);
  return env;
}

/** 尺寸收窄：WxH，宽高都必须是 32 的倍数（Tela/H3 的块对齐要求），256–1280。 */
export function normalizeTelaSize(size) {
  let width;
  let height;
  if (size && typeof size === 'object' && !Array.isArray(size)) {
    width = Math.round(Number(size.width) || 0);
    height = Math.round(Number(size.height) || 0);
  } else {
    const raw = String(size ?? '').trim();
    if (!raw) return { width: 640, height: 384, size: TELA_DEFAULT_SIZE };
    const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(raw);
    if (!m) throw telaError(TELA_ERROR_CODES.INVALID_ARGS, '尺寸必须是「宽x高」像素，例如 640x384', '例如 640x384 / 832x480；不要写 640×384p 或只给一边');
    width = Number(m[1]);
    height = Number(m[2]);
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, '尺寸必须是正整数宽高', '例如 640x384');
  }
  if (width % 32 !== 0 || height % 32 !== 0) {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, `Tela 尺寸必须 32 对齐（收到 ${width}x${height}）`, '宽高都取 32 的倍数，例如 640x384（640/32=20，384/32=12）');
  }
  if (width < 256 || height < 256 || width > 1280 || height > 1280) {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, `Tela 尺寸超出 256–1280 范围（收到 ${width}x${height}）`, '8GB 显存建议 640x384');
  }
  return { width, height, size: `${width}x${height}` };
}

/** 24fps 下把秒数换成 Tela 的 17n+5 帧（取最近的合法帧数）。 */
export function framesForSeconds(seconds) {
  const target = Math.round(Number(seconds) * TELA_FPS);
  const n = Math.max(0, Math.round((target - 5) / 17));
  return Math.max(5, Math.min(TELA_MAX_FRAMES, 17 * n + 5));
}

/** seconds 省略/0 → 默认 39 帧；否则 1–8 整数，换算成 17n+5 帧。 */
export function normalizeTelaSeconds(seconds) {
  if (seconds === undefined || seconds === null || seconds === '' || Number(seconds) === 0) {
    return { requestedSeconds: 0, seconds: Number((TELA_DEFAULT_FRAMES / TELA_FPS).toFixed(3)), frames: TELA_DEFAULT_FRAMES };
  }
  const value = Number(seconds);
  if (!Number.isInteger(value) || value < TELA_MIN_SECONDS || value > TELA_MAX_SECONDS) {
    throw telaError(
      TELA_ERROR_CODES.INVALID_ARGS,
      `Tela 时长必须是 ${TELA_MIN_SECONDS}–${TELA_MAX_SECONDS} 秒的整数（收到 ${String(seconds).slice(0, 16)}）`,
      '1–8 秒；内部按 24fps 换成 17n+5 帧（8 秒=192 帧，省略=39 帧≈1.625 秒）',
    );
  }
  return { requestedSeconds: value, seconds: value, frames: framesForSeconds(value) };
}

function normalizeAudio(audio) {
  const value = String(audio ?? 'generate').trim().toLowerCase();
  if (value !== 'generate' && value !== 'none') {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, `audio 只能是 generate 或 none（收到 ${value.slice(0, 24)}）`, '要带声音传 generate（默认）；只画面传 none');
  }
  return value;
}

function normalizeSeed(seed) {
  const n = Number(seed);
  if (seed === undefined || seed === null || seed === '' || n === 0) return Math.floor(Math.random() * 2147483647);
  if (!Number.isInteger(n) || n < 0 || n > 2147483647) {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, 'seed 必须是 0–2147483647 的整数（0=随机）', '省略或传一个正整数种子');
  }
  return n;
}

function normalizeWindowFrames(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > TELA_MAX_FRAMES) {
    throw telaError(TELA_ERROR_CODES.INVALID_ARGS, `windowFrames 必须是 0–${TELA_MAX_FRAMES} 的整数`, '0=不启用长视频分窗（留参数，未做 UI）');
  }
  return n;
}

function normalizePrompt(prompt, { required = true } = {}) {
  const text = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!text && required) throw telaError(TELA_ERROR_CODES.INVALID_ARGS, 'Tela 需要非空的画面提示词', '写清楚画面/动作/镜头，例如「一只水彩鲸鱼在蓝色海洋里缓慢游动」');
  if (text.length > 2000) throw telaError(TELA_ERROR_CODES.INVALID_ARGS, `Tela 提示词最多 2000 字（收到 ${text.length} 字）`, '缩短提示词后再试');
  if (text.includes('\0')) throw telaError(TELA_ERROR_CODES.INVALID_ARGS, '提示词含控制字符', '去掉 NUL/控制字符');
  return text;
}

/**
 * 构造 `tela.exe render` 参数（数组，直接给 spawn，不拼 PowerShell）。
 * 默认值来自 2026-12-22 真机实测：640x384 / 39 帧 / --audio generate / 8gb / spark on / preview off。
 */
export function buildRenderArgs({
  prompt, negative = '', size = TELA_DEFAULT_SIZE, frames = TELA_DEFAULT_FRAMES, seed,
  audio = 'generate', firstFrame = '', lastFrame = '', windowFrames = 0, outputPath,
  checkpoint = TELA_CHECKPOINT, lora = TELA_LORA, vramBudget = TELA_VRAM_BUDGET,
  spark = 'on', preview = 'off',
} = {}) {
  if (!outputPath) throw telaError(TELA_ERROR_CODES.INTERNAL, '缺少 Tela 输出路径');
  const args = [
    'render',
    '--checkpoint', String(checkpoint),
    '--quant', TELA_QUANT_DIT,
    '--quant', TELA_QUANT_VAE,
    '--lora', String(lora),
    '--sampler', 'euler',
    '--cfg', '1.0',
    '--shift', '6/3',
    '--size', String(size),
    '--frames', String(frames),
    '--audio', normalizeAudio(audio),
    '--vram-budget', String(vramBudget),
    '--spark', String(spark),
    '--preview', String(preview),
    '--seed', String(normalizeSeed(seed)),
    '--prompt', String(prompt),
  ];
  if (negative) args.push('--prompt-neg', String(negative));
  if (firstFrame) args.push('--first-frame', String(firstFrame));
  if (lastFrame) args.push('--last-frame', String(lastFrame));
  if (Number(windowFrames) > 0) args.push('--window-frames', String(Number(windowFrames)));
  args.push('-o', String(outputPath));
  return args;
}

/** 诊断脱敏：去 ANSI、换掉用户主目录/模型目录、抹掉密钥样串，限长。 */
export function sanitizeTelaOutput(text, { homeDir = '', paths = null, maxChars = 1200 } = {}) {
  let out = String(text ?? '');
  out = out.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const home = String(homeDir || os.homedir() || '');
  if (home) out = out.split(home).join('<home>');
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\r\n]+/gi, '<home>');
  for (const value of [paths?.modelsDir, paths?.cacheDir, paths?.spillDir, paths?.exe]) {
    if (value) out = out.split(String(value)).join('<tela>');
  }
  out = out.replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1<redacted>');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <redacted>');
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

/** 诊断尾部再抹掉提示词正文（Tela 日志可能回显 prompt；诊断不需要正文）。 */
function scrubDiagnostics(text, { prompt = '', negative = '', paths = null, maxChars = 800 } = {}) {
  let out = String(text ?? '');
  if (prompt) out = out.split(String(prompt)).join('<prompt>');
  if (negative) out = out.split(String(negative)).join('<negative>');
  return sanitizeTelaOutput(out, { paths, maxChars });
}

/**
 * 结束一棵自有进程树：Windows 用 taskkill /T /F（不按名字杀，只按本次 spawn 的 pid）；
 * 其它平台优先杀进程组。**不接收进程名，绝不误杀用户开着的 Tela/ComfyUI。**
 */
export function killProcessTree(pid, { spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const id = Number(pid);
    if (!Number.isFinite(id) || id <= 0) { resolve(false); return; }
    if (process.platform === 'win32') {
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
      let child = null;
      try {
        child = spawnImpl('taskkill', ['/PID', String(id), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        try { process.kill(id, 'SIGKILL'); } catch {}
        finish(false);
        return;
      }
      child.once?.('error', () => { try { process.kill(id, 'SIGKILL'); } catch {} finish(false); });
      child.once?.('exit', () => finish(true));
      const timer = setTimeout(() => finish(true), 5000);
      timer.unref?.();
      return;
    }
    try { process.kill(-id, 'SIGKILL'); resolve(true); } catch {
      try { process.kill(id, 'SIGKILL'); resolve(true); } catch { resolve(false); }
    }
  });
}

function childOn(child, event, handler) {
  if (child && typeof child.once === 'function') child.once(event, handler);
  else if (child && typeof child.on === 'function') child.on(event, handler);
}

function collectOutput(stream, bucket) {
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('data', (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    bucket.text = (bucket.text + text).slice(-65536);
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    if (lines.length) {
      bucket.lines.push(...lines);
      if (bucket.lines.length > 40) bucket.lines.splice(0, bucket.lines.length - 40);
      const m = /(\d{1,3})\s*%/.exec(lines[lines.length - 1]);
      if (m && typeof bucket.onPercent === 'function') {
        const percent = Math.max(0, Math.min(99, Number(m[1]) || 0));
        try { bucket.onPercent(percent); } catch {}
      }
    }
  });
}

/** 默认 ffprobe：只读校验 mp4 的视频/音轨/时长/分辨率；找不到 ffprobe 就明确失败（不猜“应该没问题”）。 */
export function defaultProbeVideo(file, { ffprobePath = '', spawnImpl = spawn, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const exe = String(ffprobePath || defaultFfprobe(process.env) || '');
    if (!exe) { resolve({ ok: false, code: 'TELA_FFPROBE_MISSING', error: '找不到 ffprobe' }); return; }
    let child;
    try {
      child = spawnImpl(exe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', String(file)], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: 'TELA_FFPROBE_SPAWN', error: String(error?.message || error).slice(0, 160) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on?.('data', (chunk) => { stdout = (stdout + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-4 * 1024 * 1024); });
    child.stderr?.on?.('data', (chunk) => { stderr = (stderr + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-8192); });
    let done = false;
    let timer = null;
    const finish = (value) => { if (!done) { done = true; if (timer) clearTimeout(timer); resolve(value); } };
    timer = setTimeout(() => {
      try { child.kill?.('SIGKILL'); } catch {}
      finish({ ok: false, code: 'TELA_FFPROBE_TIMEOUT', error: 'ffprobe 超时' });
    }, Math.max(1000, Number(timeoutMs) || 20000));
    timer.unref?.();
    childOn(child, 'error', (error) => finish({ ok: false, code: 'TELA_FFPROBE_SPAWN', error: String(error?.message || error).slice(0, 160) }));
    childOn(child, 'exit', (code) => {
      if (done) return;
      if (Number(code) !== 0) { finish({ ok: false, code: 'TELA_FFPROBE_FAILED', error: sanitizeTelaOutput(stderr || 'ffprobe 返回非 0', { maxChars: 300 }) }); return; }
      let json;
      try { json = JSON.parse(stdout); } catch { finish({ ok: false, code: 'TELA_FFPROBE_JSON', error: 'ffprobe 输出不是 JSON' }); return; }
      const streams = Array.isArray(json?.streams) ? json.streams : [];
      const video = streams.find((s) => s && s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
      const audio = streams.find((s) => s && s.codec_type === 'audio');
      const duration = Number(json?.format?.duration) || Number(video?.duration) || 0;
      const width = Number(video?.width) || 0;
      const height = Number(video?.height) || 0;
      if (!video || !(duration > 0) || !(width > 0) || !(height > 0)) {
        finish({ ok: false, code: 'TELA_BAD_MEDIA', error: 'mp4 里没有可用的视频轨/时长/分辨率' });
        return;
      }
      finish({
        ok: true, width, height, durationMs: Math.round(duration * 1000),
        hasAudio: Boolean(audio), audioCodec: String(audio?.codec_name || ''), videoCodec: String(video?.codec_name || ''),
        fps: Number(video?.avg_frame_rate?.split('/')?.[0]) || 0, bytes: Number(json?.format?.size) || 0,
      });
    });
  });
}

/** 从 doctor 输出里找 JSON（stdout 可能混着进度/日志行）。 */
export function parseTelaDoctorJson(text) {
  const raw = String(text ?? '');
  const candidates = [raw.trim()];
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
  candidates.push(...lines);
  for (const candidate of candidates) {
    if (!candidate || (candidate[0] !== '{' && candidate[0] !== '[')) continue;
    try { const parsed = JSON.parse(candidate); if (parsed && typeof parsed === 'object') return parsed; } catch {}
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { const parsed = JSON.parse(raw.slice(start, end + 1)); if (parsed && typeof parsed === 'object') return parsed; } catch {}
  }
  return null;
}

/**
 * 只读 `tela.exe doctor --json`（必须带 TELA_MODELS + COMFYUI_MODELS=off）；失败不抛，返回结构化结果。
 */
export function runTelaDoctor(options = {}) {
  const env = options.env || process.env;
  const paths = resolveTelaPaths({ env, ...(options.paths || {}) });
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || TELA_DOCTOR_TIMEOUT_MS);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    if (!isFile(paths.exe)) {
      finish({ ok: false, code: TELA_ERROR_CODES.NOT_CONFIGURED, error: '找不到 tela.exe', missing: checkTelaFiles(paths).missing });
      return;
    }
    let child;
    try {
      child = spawnImpl(paths.exe, ['doctor', '--json'], {
        cwd: path.dirname(paths.exe), env: buildTelaEnv({ baseEnv: env, paths, outputDir: paths.cacheDir }),
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ ok: false, code: TELA_ERROR_CODES.UNAVAILABLE, error: String(error?.message || error).slice(0, 200) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on?.('data', (chunk) => { stdout = (stdout + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-262144); });
    child.stderr?.on?.('data', (chunk) => { stderr = (stderr + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-32768); });
    const timer = setTimeout(() => {
      try { child.kill?.('SIGKILL'); } catch {}
      finish({ ok: false, code: TELA_ERROR_CODES.TIMEOUT, error: `tela doctor 超过 ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    childOn(child, 'error', (error) => { clearTimeout(timer); finish({ ok: false, code: TELA_ERROR_CODES.UNAVAILABLE, error: String(error?.message || error).slice(0, 200) }); });
    childOn(child, 'exit', (code) => {
      clearTimeout(timer);
      if (settled) return;
      const parsed = parseTelaDoctorJson(stdout);
      if (Number(code) === 0 && parsed && parsed.ok === true) { finish({ ok: true, doctor: parsed }); return; }
      finish({
        ok: false,
        code: parsed && parsed.ok === false ? TELA_ERROR_CODES.NOT_CONFIGURED : TELA_ERROR_CODES.UNAVAILABLE,
        exitCode: Number(code) || 0,
        error: sanitizeTelaOutput(stderr || stdout || 'tela doctor 未通过', { paths, maxChars: 400 }),
        doctor: parsed || null,
      });
    });
  });
}

/** 健康三态（只读）：先查 exe+5 权重，再跑 doctor（可注入）。永不抛。 */
export async function probeTelaHealth(options = {}) {
  const env = options.env || process.env;
  const paths = resolveTelaPaths({ env, ...(options.paths || {}) });
  const deps = checkTelaFiles(paths);
  if (!deps.ok) {
    return {
      state: 'unconfigured',
      reasons: [{ code: TELA_ERROR_CODES.NOT_CONFIGURED, hint: `本机缺少 ${deps.missing.slice(0, 4).join(' / ')}${deps.missing.length > 4 ? ' 等' : ''}（不自动下载）` }],
      deps,
      paths: { exe: paths.exe, modelsDir: paths.modelsDir },
    };
  }
  let doctor;
  try {
    doctor = options.doctorImpl
      ? await options.doctorImpl({ paths, env })
      : await runTelaDoctor({ paths, env, spawnImpl: options.spawnImpl, timeoutMs: options.doctorTimeoutMs });
  } catch (error) {
    doctor = { ok: false, code: TELA_ERROR_CODES.UNAVAILABLE, error: String(error?.message || error).slice(0, 200) };
  }
  if (!doctor || doctor.ok !== true) {
    const missing = Array.isArray(doctor?.missing) ? doctor.missing : [];
    const notConfigured = doctor?.code === TELA_ERROR_CODES.NOT_CONFIGURED || missing.length > 0;
    return {
      state: notConfigured ? 'unconfigured' : 'unavailable',
      reasons: [{
        code: notConfigured ? TELA_ERROR_CODES.NOT_CONFIGURED : TELA_ERROR_CODES.UNAVAILABLE,
        hint: notConfigured
          ? `Tela 文件在，但 doctor 说还缺 ${missing.slice(0, 3).join(' / ') || '模型/路径'}；请主人确认 <本机路径> 安装`
          : `tela doctor --json 没通过（已脱敏）：${String(doctor?.error || '原因未知').slice(0, 120)}；不自动启动、不下载权重`,
      }],
      deps,
      doctor: doctor?.doctor || null,
    };
  }
  const doctorJson = doctor.doctor || {};
  const gpu = doctorJson?.gpu || doctorJson?.hardware?.gpu || null;
  return {
    state: 'ready',
    reasons: [],
    deps,
    doctor: doctorJson,
    gpu: gpu
      ? {
        name: String(gpu.name || ''),
        vramTotalMb: Number(gpu.vram_total_mb || gpu.vramTotalMb || 0) || 0,
        vramFreeMb: Number(gpu.vram_free_mb || gpu.vramFreeMb || 0) || 0,
      }
      : null,
    paths: { exe: paths.exe, modelsDir: paths.modelsDir },
  };
}

function writeFrameFile(dir, input, baseName) {
  if (!input) return '';
  if (typeof input === 'string') {
    if (!isFile(input)) throw telaError(TELA_ERROR_CODES.MEDIA_INVALID, `首帧/尾帧不可读：${path.basename(input)}`, '换受控引用（mediaRef）或把图片放进收件箱/成片目录后再传');
    return input;
  }
  if (input && typeof input === 'object' && Buffer.isBuffer(input.buffer)) {
    const rawExt = String(input.ext || path.extname(String(input.filename || '')) || '.png').toLowerCase();
    const ext = /^\.[a-z0-9]{1,5}$/.test(rawExt) ? rawExt : '.png';
    const file = path.join(dir, `${baseName}${ext}`);
    fs.writeFileSync(file, input.buffer);
    return file;
  }
  const candidate = String(input?.path || '');
  if (candidate && isFile(candidate)) return candidate;
  throw telaError(TELA_ERROR_CODES.MEDIA_INVALID, '首帧/尾帧输入不合法（需要 mediaRef/path/图片 Buffer）', '从收件箱/成片目录挑一张图，或用统一 mediaRef');
}

function classifyRenderFailure(text) {
  if (/out of memory|OOM|CUDA_ERROR_OUT_OF_MEMORY|allocation failed|显存不足|vram.*(exceed|不足)/i.test(text)) {
    return {
      code: TELA_ERROR_CODES.OOM,
      message: 'Tela 显存不足（已脱敏）',
      hint: '先关掉 ComfyUI/别的占显存程序（不自动杀）；换小一点尺寸/短一点时长再试',
    };
  }
  if (/checkpoint|no such file|not found|missing|weights?.*(missing|not)|TELA_MODELS/i.test(text)) {
    return {
      code: TELA_ERROR_CODES.NOT_CONFIGURED,
      message: 'Tela 找不到所需权重/模型文件（已脱敏）',
      hint: '确认 <本机路径> 下 5 个权重齐全；适配器不会自动下载',
    };
  }
  return {
    code: TELA_ERROR_CODES.UNAVAILABLE,
    message: 'Tela 渲染失败（已脱敏）',
    hint: '看 Tela 日志/显存占用；稍后重试，或换 engine=comfyui',
  };
}

/**
 * 跑一次 Tela render。
 * @returns {Promise<{ok:true, mediaRef:object|null, path:string, model:string, seed:number, width:number, height:number,
 *   durationMs:number, audio:boolean, audioCodec:string, videoCodec:string, frames:number, requestedSeconds:number,
 *   bytes:number, ms:number, size:string}>}
 */
export async function runTelaRender(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const spawnImpl = options.spawnImpl || spawn;
  const killTree = options.killTree || ((pid) => killProcessTree(pid, { spawnImpl }));
  const probeVideo = options.probeVideo || defaultProbeVideo;
  const startedAt = now();
  const paths = resolveTelaPaths({ env, ...(options.paths || {}) });
  const deps = checkTelaFiles(paths);
  if (!deps.ok) {
    throw telaError(
      TELA_ERROR_CODES.NOT_CONFIGURED,
      `Tela 未配置：缺少 ${deps.missing.slice(0, 4).join(' / ')}${deps.missing.length > 4 ? ' 等' : ''}`,
      '需要 <本机路径> 与 <本机路径> 下 5 个权重；不自动下载、不自动启动 Studio',
      { details: { missing: deps.missing.slice(0, 8), exe: path.basename(paths.exe) } },
    );
  }
  const prompt = normalizePrompt(options.prompt);
  const negative = String(options.negative ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const sizeInfo = normalizeTelaSize(options.size);
  const secondsInfo = normalizeTelaSeconds(options.seconds);
  const audio = normalizeAudio(options.audio);
  const seed = normalizeSeed(options.seed);
  const windowFrames = normalizeWindowFrames(options.windowFrames);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || TELA_DEFAULT_TIMEOUT_MS);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-tela-'));
  if (!path.basename(tmpDir).startsWith('genzai-')) throw telaError(TELA_ERROR_CODES.INTERNAL, '临时目录越界');
  const outPath = path.join(tmpDir, 'tela-render.mp4');
  let stdoutBucket = { text: '', lines: [], onPercent: (percent) => { try { options.onProgress?.({ stage: 'running', percent }); } catch {} } };
  let stderrBucket = { text: '', lines: [], onPercent: null };
  try {
    const firstFrame = writeFrameFile(tmpDir, options.firstFrame, 'first-frame');
    const lastFrame = writeFrameFile(tmpDir, options.lastFrame, 'last-frame');
    const args = buildRenderArgs({
      prompt, negative, size: sizeInfo.size, frames: secondsInfo.frames, seed, audio,
      firstFrame, lastFrame, windowFrames, outputPath: outPath,
      checkpoint: options.checkpoint, lora: options.lora, vramBudget: options.vramBudget,
      spark: options.spark, preview: options.preview,
    });
    const telaEnv = buildTelaEnv({ baseEnv: env, paths, outputDir: tmpDir });
    let child;
    try {
      child = spawnImpl(paths.exe, args, {
        cwd: tmpDir, env: telaEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw telaError(TELA_ERROR_CODES.UNAVAILABLE, 'Tela 启动失败（可执行文件不可运行/被拦）', '检查 <本机路径>、CUDA 运行库与杀软拦截；不自动重装', { details: { cause: String(error?.message || error).slice(0, 160) } });
    }
    if (!child || typeof child.pid !== 'number') {
      throw telaError(TELA_ERROR_CODES.UNAVAILABLE, 'Tela 没有拿到进程句柄', '检查 spawn 实现/系统权限；不自动重试');
    }
    collectOutput(child.stdout, stdoutBucket);
    collectOutput(child.stderr, stderrBucket);
    const exit = await new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (options.signal) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
      };
      const stop = async (code, message, hint) => {
        if (done) return;
        done = true;
        cleanup();
        try { await killTree(child.pid); } catch {}
        reject(telaError(code, message, hint));
      };
      const onAbort = () => { void stop(TELA_ERROR_CODES.CANCELLED, 'Tela 渲染已取消', '已结束本次自有 tela 进程树；没有保留半成品'); };
      childOn(child, 'error', (error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(telaError(TELA_ERROR_CODES.UNAVAILABLE, 'Tela 启动/运行失败（已脱敏）', '检查 tela.exe 与 CUDA 运行库；杀软拦截也会导致', { details: { cause: String(error?.message || error).slice(0, 160) } }));
      });
      childOn(child, 'exit', (code, signal) => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ code: Number(code) || 0, signal: String(signal || '') });
      });
      if (options.signal) {
        if (options.signal.aborted) { onAbort(); return; }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => { void stop(TELA_ERROR_CODES.TIMEOUT, `Tela 渲染超时（${Math.round(timeoutMs / 1000)} 秒）`, '首跑含权重加载会更慢；可增大 timeoutMs，或换更短时长/更小尺寸'); }, timeoutMs);
    });
    const stderrTail = scrubDiagnostics(stderrBucket.lines.slice(-16).join('\n'), { prompt, negative, paths });
    const stdoutTail = scrubDiagnostics(stdoutBucket.lines.slice(-16).join('\n'), { prompt, negative, paths });
    if (exit.code !== 0) {
      const combined = `${stdoutBucket.text}\n${stderrBucket.text}`;
      const mapped = classifyRenderFailure(combined);
      throw telaError(mapped.code, mapped.message, mapped.hint, {
        details: { exitCode: exit.code, signal: exit.signal || '', stderrTail, stdoutTail },
      });
    }
    let stat;
    try { stat = fs.statSync(outPath); } catch {
      throw telaError(TELA_ERROR_CODES.BAD_OUTPUT, 'Tela 返回成功但没找到 mp4', '看 Tela 是否把输出写到了别处；重试一次，持续失败看 Tela 日志', { details: { stderrTail, stdoutTail } });
    }
    if (!stat.isFile() || stat.size < 1024) {
      throw telaError(TELA_ERROR_CODES.BAD_OUTPUT, 'Tela 产出的 mp4 为空或过小', '重试一次；持续失败看 Tela 日志/显存', { details: { bytes: Number(stat.size) || 0 } });
    }
    let probe;
    try {
      probe = await probeVideo(outPath, { ffprobePath: paths.ffprobe, spawnImpl, timeoutMs: 20000 });
    } catch (error) {
      probe = { ok: false, code: 'TELA_FFPROBE_SPAWN', error: String(error?.message || error).slice(0, 160) };
    }
    if (!probe || probe.ok !== true) {
      throw telaError(TELA_ERROR_CODES.BAD_OUTPUT, 'Tela 产物没有通过 ffprobe 校验（不是可用的 mp4）', '重试一次；持续失败看 Tela 日志与磁盘空间', {
        details: { probeCode: String(probe?.code || 'TELA_BAD_MEDIA'), probeError: String(probe?.error || '').slice(0, 160), stderrTail },
      });
    }
    if (audio === 'generate' && probe.hasAudio !== true) {
      throw telaError(TELA_ERROR_CODES.BAD_OUTPUT, 'Tela 产出的 mp4 没有音轨（要求带声音）', '确认 audio=generate 与 H3 音频 VAE 权重；需要无声可用 audio=none', { details: { stderrTail } });
    }
    let mediaRef = null;
    if (options.persist !== false) {
      if (!options.dataHome) throw telaError(TELA_ERROR_CODES.INTERNAL, '缺少 dataHome，无法登记统一 MediaRef');
      try {
        mediaRef = storeArtifact({
          dataHome: options.dataHome, workspaceRoot: options.workspaceRoot || '',
          srcPath: outPath, kind: 'video', mime: 'video/mp4', ext: '.mp4',
          durationMs: probe.durationMs, width: probe.width, height: probe.height,
          provenance: { adapter: TELA_ADAPTER_ID, model: TELA_MODEL_ID, taskId: String(options.taskId || '') },
          prefix: 'tela', source: TELA_ADAPTER_ID, originTaskId: String(options.taskId || ''),
          now: () => (typeof now === 'function' ? now() : Date.now()),
        });
      } catch (error) {
        throw telaError(TELA_ERROR_CODES.BAD_OUTPUT, 'Tela 产物登记统一 MediaRef 失败', '检查 <DATA_HOME>/capabilities/media 可写/磁盘空间', { details: { cause: String(error?.message || error).slice(0, 160) } });
      }
    }
    return {
      ok: true,
      mediaRef,
      path: mediaRef?.path || '',
      model: TELA_MODEL_ID,
      seed,
      width: probe.width,
      height: probe.height,
      durationMs: probe.durationMs,
      audio: Boolean(probe.hasAudio),
      audioCodec: String(probe.audioCodec || ''),
      videoCodec: String(probe.videoCodec || ''),
      frames: secondsInfo.frames,
      requestedSeconds: secondsInfo.requestedSeconds,
      bytes: Number(stat.size) || 0,
      size: sizeInfo.size,
      ms: Math.max(0, now() - startedAt),
      stderrTail,
    };
  } finally {
    if (options.keepTemp !== true) {
      try {
        if (path.basename(tmpDir).startsWith('genzai-')) fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch { /* 清理失败不影响结果；下次启动会扫自己的 genzai-* 临时目录 */ }
    }
  }
}

/**
 * 给画画服务用的薄封装：health（缓存）+ generate（直跑 runTelaRender）。
 * 不自行排队、不占租约——单队列与 GPU 租约由 paint-service 负责。
 */
export function createTelaVideoEngine(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const paths = resolveTelaPaths({ env, ...(options.paths || {}) });
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || TELA_DEFAULT_TIMEOUT_MS);
  const healthCacheMs = Math.max(0, Number(options.healthCacheTtlMs ?? TELA_HEALTH_CACHE_MS) || 0);
  const run = options.run || runTelaRender;
  let cache = null;
  return {
    id: TELA_ADAPTER_ID,
    async health({ force = false } = {}) {
      if (!force && cache && (now() - cache.at) < healthCacheMs) return cache.value;
      const value = await probeTelaHealth({ paths, env, doctorImpl: options.doctorImpl, spawnImpl: options.spawnImpl, doctorTimeoutMs: options.doctorTimeoutMs });
      cache = { at: now(), value };
      return value;
    },
    async generate({
      prompt, negative = '', size, seconds, seed, audio = 'generate',
      firstFrame = null, lastFrame = null, windowFrames = 0,
      commandId = '', signal = null, onProgress = null, timeoutMs: callTimeoutMs,
    } = {}) {
      return run({
        prompt, negative, size, seconds, seed, audio, firstFrame, lastFrame, windowFrames,
        timeoutMs: Math.max(1000, Number(callTimeoutMs) || timeoutMs),
        dataHome: options.dataHome, workspaceRoot: options.workspaceRoot,
        taskId: String(commandId || ''), paths, env, now,
        spawnImpl: options.spawnImpl, probeVideo: options.probeVideo, killTree: options.killTree,
        persist: options.persist, keepTemp: options.keepTemp,
        signal, onProgress,
      });
    },
  };
}
