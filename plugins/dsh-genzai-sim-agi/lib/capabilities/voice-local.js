/**
 * @file lib/capabilities/voice-local.js
 * @role P76-S5 本地说话（speak）适配器核心：audiocpp_cli --task tts --family voxcpm2（真实本机免费推理）。
 * @exports VOICE_LOCAL_ADAPTER_IDS, VOXCPM2_MODEL_ID, VOXCPM2_MAX_CHARS, VOXCPM2_SAMPLE_RATE, VOICE_VERIFICATION,
 *          resolveVoicePaths, readVoiceStackStatus, synthesizeVoxCpm2, parseWavInfo
 * @note 只有“说话”能力（speak）；不冒充唱歌/歌曲（sing/song 不由本模块提供）。
 *       只写 <DATA_HOME>/capabilities/media/ 新产物；临时目录在 %TEMP%\\genzai-* 并清理；不访问外网、不下载权重。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAudioPaths, runProcess } from './audio-local.js';
import { storeArtifact, withTempDir, domainError } from './audio-media.js';

export const VOICE_LOCAL_ADAPTER_IDS = Object.freeze({
  speak: 'local.audiocpp.tts',
  minimax: 'cloud.minimax.tts',
  volcengine: 'cloud.volcengine.tts',
});
export const VOXCPM2_MODEL_ID = 'audiocpp-voxcpm2';
/** 单次最多 300 字：VoxCPM2 48kHz 说话约 4–6 字/秒，300 字可能接近分钟级；更长请拆分多次合成。 */
export const VOXCPM2_MAX_CHARS = 300;
export const VOXCPM2_SAMPLE_RATE = 48000;
export const VOXCPM2_TIMEOUT_MS = 105000;
export const VOXCPM2_LANGUAGES = Object.freeze(['zh', 'en', 'auto']);

/**
 * 真实本地冒烟结论（2026-12-20，RTX 5060 8GB / Vulkan / audiocpp_cli 0.9.8-mr3）：
 * 证据 _work/P76/s5/logs/smoke-voxcpm2-cli.log：exit 0，wall 9.5s（首次含加载），推理 1.5s，48kHz 单声道 PCM16，
 * 4.32s / 414,764 字节，mean -15.4dB / max -0.7dB（非静音）；未做人工听感验收。
 * Qwen3-TTS 三模型已知加载崩溃（前序记录），不列入；CosyVoice3 需要参考音频+转写，本适配器不做声音克隆。
 */
export const VOICE_VERIFICATION = Object.freeze({
  [VOXCPM2_MODEL_ID]: Object.freeze({
    verified: true,
    at: '2026-12-20',
    evidence: '_work/P76/s5/logs/smoke-voxcpm2-cli.log',
    note: '短句真实本地冒烟通过（wav 48kHz 单声道）；人声质量由主人在 S10 试听验收',
  }),
});

function isFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}

/** 说话依赖路径（可用环境变量覆盖，便于测试/换机）；不启动服务、不访问网络。 */
export function resolveVoicePaths({ repoRoot = '', env = process.env } = {}) {
  const audio = resolveAudioPaths({ repoRoot, env });
  const e = env || {};
  const customModel = String(e.GENZAI_VOICE_VOXCPM2_MODEL || '').trim();
  const voxcpm2Model = customModel
    ? path.resolve(customModel)
    : path.join(audio.modelsRoot, 'mirli-data', 'models', 'audiocpp', 'VoxCPM2-GGUF', 'voxcpm2-q8_0.gguf');
  // P76-S5 D1：主人 2026-12-20 批准下载的 ACE-Step 1.5 Turbo q8_0（本地歌曲生成，不是说话/克隆）。
  const customAce = String(e.GENZAI_SONG_ACESTEP_MODEL || '').trim();
  const aceStepModel = customAce
    ? path.resolve(customAce)
    : path.join(audio.modelsRoot, 'mirli-data', 'models', 'audiocpp', 'ACE-Step1.5-GGUF', 'turbo', 'ace-step-1.5-turbo-q8_0.gguf');
  return {
    ...audio,
    voxcpm2Model,
    aceStepModel,
    ttsTimeoutMs: Math.max(1000, Number(e.GENZAI_VOICE_TTS_TIMEOUT_MS) || VOXCPM2_TIMEOUT_MS),
    // 歌曲生成（ACE-Step）明显慢于说话；默认 15 分钟进程超时（内核生产任务截止 30 分钟，允许环境变量调整）。
    songTimeoutMs: Math.max(1000, Number(e.GENZAI_SONG_TIMEOUT_MS) || 900000),
    vkDevice: String(e.GGML_VK_VISIBLE_DEVICES || '1'),
  };
}

/** 只读本地说话栈状态（不含路径给角色；页面诊断可用 reasons）。 */
export function readVoiceStackStatus({ paths = resolveVoicePaths(), now = Date.now } = {}) {
  const cliOk = isFile(paths.cliPath);
  const modelOk = isFile(paths.voxcpm2Model);
  const ver = VOICE_VERIFICATION[VOXCPM2_MODEL_ID];
  const reasons = [];
  if (!cliOk) reasons.push({ code: 'VOICE_CLI_MISSING', hint: '本机缺少 audio.cpp 运行时 audiocpp_cli.exe' });
  if (!modelOk) reasons.push({ code: 'VOXCPM2_MODEL_MISSING', hint: '本机未安装 VoxCPM2 权重（适配器不自动下载）' });
  if (!ver || ver.verified !== true) reasons.push({ code: 'VOXCPM2_NOT_VERIFIED', hint: 'VoxCPM2 尚未通过真实本地冒烟' });
  const ready = reasons.length === 0;
  return {
    ok: true,
    schemaVersion: 1,
    checkedAt: new Date(now()).toISOString(),
    speak: {
      state: ready ? 'ready' : 'unconfigured',
      adapter: VOICE_LOCAL_ADAPTER_IDS.speak,
      model: VOXCPM2_MODEL_ID,
      format: 'wav',
      sampleRate: VOXCPM2_SAMPLE_RATE,
      channels: 1,
      maxInputChars: VOXCPM2_MAX_CHARS,
      languages: [...VOXCPM2_LANGUAGES],
      supports: { speed: false, voiceClone: false, stream: false, sing: false },
      verified: Boolean(ver && ver.verified === true),
      evidence: ver?.evidence || '',
    },
    models: {
      [VOXCPM2_MODEL_ID]: {
        label: 'VoxCPM2（本地说话 · 默认音色）',
        state: ready ? 'ready' : 'unconfigured',
        reason: reasons.map((r) => r.hint).join('；'),
        verified: Boolean(ver && ver.verified === true),
      },
    },
    deps: { cli: cliOk, voxcpm2Model: modelOk },
    notes: [
      '只有说话（speak）：唱歌/歌曲（sing/song）没有可用模型，不拿说话 TTS 冒充',
      'Qwen3-TTS 三模型已知在 audio.cpp 加载崩溃（前序记录），不列入主/备，除非上游修复并重新真实验活',
      'CosyVoice3 需要参考音频+转写（声音克隆），当前版本不强制、不默认启用',
    ],
  };
}

/** 解析 WAV（RIFF/WAVE）头：返回采样率/声道/位深/字节率/时长。坏文件返回 ok:false。 */
export function parseWavInfo(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return { ok: false };
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return { ok: false };
    let off = 12;
    let fmt = null;
    let dataSize = 0;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'fmt ' && off + 24 <= buf.length) {
        fmt = {
          audioFormat: buf.readUInt16LE(off + 8),
          channels: buf.readUInt16LE(off + 10),
          sampleRate: buf.readUInt32LE(off + 12),
          byteRate: buf.readUInt32LE(off + 16),
          bitsPerSample: buf.readUInt16LE(off + 22),
        };
      } else if (id === 'data') {
        dataSize = Math.max(0, Math.min(size, buf.length - (off + 8)));
        break;
      }
      off += 8 + size + (size % 2);
    }
    if (!fmt || !fmt.sampleRate || !fmt.byteRate || !fmt.channels) return { ok: false };
    const durationMs = Math.round((dataSize / fmt.byteRate) * 1000);
    return { ok: true, ...fmt, dataSize, durationMs };
  } catch { return { ok: false }; }
}

function oomLike(raw) {
  return /\bout of memory\b|\boom\b|failed to allocate|allocat\w* fail|insufficient (?:memory|vram)|vk_error|VK_ERROR_OUT_OF/i.test(String(raw || ''));
}

/**
 * 真实调用 VoxCPM2 合成一句，落 <DATA_HOME>/capabilities/media 并返回 speak 结果。
 * @param {{text:string, voice?:string, language?:string, format?:string, dataHome:string, workspaceRoot?:string,
 *          paths?:object, run?:Function, signal?:AbortSignal|null, taskId?:string, now?:Function, env?:object, timeoutMs?:number}} opts
 */
export async function synthesizeVoxCpm2({
  text, voice = 'default', language = '', format = 'wav', dataHome, workspaceRoot = '', paths = resolveVoicePaths(),
  run = runProcess, signal = null, taskId = '', now = Date.now, env = process.env, timeoutMs = 0,
} = {}) {
  const say = String(text ?? '').trim();
  if (!say) throw domainError('CAPABILITY_INVALID_ARGS', '要合成的内容是空的', '给 params.text 一段非空文字');
  if (say.length > VOXCPM2_MAX_CHARS) {
    throw domainError('CAPABILITY_INVALID_ARGS', `VoxCPM2 本地适配器单次最多 ${VOXCPM2_MAX_CHARS} 字（收到 ${say.length} 字）`, '把文本拆成更短的几句分别合成；不要一次塞长文');
  }
  const v = String(voice ?? '').trim() || 'default';
  if (v !== 'default') {
    throw domainError('CAPABILITY_INVALID_ARGS', 'VoxCPM2 本地适配器只支持默认音色（voice="default"）', '省略 voice 或传 "default"；参考音频/声音克隆不在当前版本支持范围');
  }
  const fmt = String(format ?? '').trim().toLowerCase() || 'wav';
  if (fmt !== 'wav') throw domainError('CAPABILITY_INVALID_ARGS', `VoxCPM2 本地适配器只输出 wav（收到 ${fmt}）`, '省略 format 或传 "wav"');
  let lang = String(language ?? '').trim().toLowerCase();
  if (lang === 'auto') lang = '';
  if (lang && !['zh', 'en'].includes(lang)) {
    throw domainError('CAPABILITY_INVALID_ARGS', `VoxCPM2 本地适配器语言只支持 zh/en/auto（收到 ${String(language).slice(0, 16)}）`, '省略 language 或传 zh/en/auto');
  }
  if (!dataHome) throw domainError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '适配器装配错误');
  if (!isFile(paths.cliPath)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地说话引擎 audiocpp_cli 不存在', '请主人检查 audio.cpp 运行时路径；模型/运行时不由适配器下载');
  if (!isFile(paths.voxcpm2Model)) throw domainError('CAPABILITY_NOT_CONFIGURED', 'VoxCPM2 权重文件不存在（未安装）', '本适配器不自动下载权重；请主人在本机安装后再试');

  return withTempDir({ prefix: 'genzai-voice-', baseDir: os.tmpdir() }, async (tmp) => {
    const out = path.join(tmp, 'speech.wav');
    const args = [
      '--task', 'tts', '--family', 'voxcpm2', '--model', paths.voxcpm2Model, '--backend', String(paths.backend || 'vulkan'),
      '--text', say, '--out', out, '--log', '--metrics',
    ];
    // 语言：VoxCPM2 自动检测；显式 zh/en 时透传（已实测 --language zh exit 0）。
    if (lang) args.push('--language', lang);
    const childEnv = { ...(env || {}), GGML_VK_VISIBLE_DEVICES: String(env?.GGML_VK_VISIBLE_DEVICES || paths.vkDevice || '1') };
    const r = await run(paths.cliPath, args, {
      timeoutMs: Math.max(1000, Number(timeoutMs) || Number(paths.ttsTimeoutMs) || VOXCPM2_TIMEOUT_MS),
      signal, env: childEnv, maxOutput: 1024 * 1024,
    }) || {};
    if (r.aborted || r.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '本地说话合成已取消', '');
    if (r.timedOut || r.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '本地说话合成超时', '可缩短文本后重试；不会自动重试');
    if (r.spawnError || r.code === 'AUDIO_SPAWN') throw domainError('CAPABILITY_UNAVAILABLE', '本地说话引擎无法启动（依赖程序不存在或不可执行）', '请主人检查 audio.cpp 运行时路径');
    const rawForScan = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (!r.ok) {
      if (oomLike(rawForScan)) throw domainError('CAPABILITY_UNAVAILABLE', '本地显存/内存不足，说话模型加载或推理失败', '关闭占用显存/内存的程序后再试，或缩短文本；原始日志已脱敏', { retryable: true });
      throw domainError('CAPABILITY_PROVIDER_ERROR', `本地说话合成失败（退出码 ${r.exitCode ?? '未知'}；原始输出已脱敏）`, '稍后重试；仍失败请主人查看本地说话引擎诊断', { retryable: true });
    }
    let buf = null;
    try { buf = fs.readFileSync(out); } catch { buf = null; }
    if (!buf || buf.length === 0) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地说话没有产出音频文件', '稍后重试；仍失败请主人查看本地说话引擎诊断');
    const info = parseWavInfo(buf);
    if (!info.ok) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地说话产出的文件不是有效 WAV 音频', '稍后重试；仍失败请主人查看本地说话引擎诊断');
    // 以实际写出的 WAV 头为准（不拿引擎日志里的 metrics 覆盖空/坏音频）。
    const durationMs = info.durationMs;
    if (!(durationMs > 0)) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地说话产出的是 0 秒空音频', '换一句更完整的文本重试；不会自动重试');
    const ref = storeArtifact({
      dataHome, workspaceRoot, srcPath: out, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs,
      provenance: { adapter: VOICE_LOCAL_ADAPTER_IDS.speak, model: VOXCPM2_MODEL_ID, taskId }, prefix: 'voice', now,
    });
    return {
      media: [ref],
      text: say,
      voice: 'default',
      language: lang || 'auto',
      durationMs,
      format: 'wav',
      _meta: { durationMs, sampleRate: info.sampleRate, channels: info.channels, chars: say.length, elapsedMs: Number(r.elapsedMs) || 0, adapter: VOICE_LOCAL_ADAPTER_IDS.speak, model: VOXCPM2_MODEL_ID },
    };
  });
}
