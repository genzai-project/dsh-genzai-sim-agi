/**
 * @file lib/capabilities/voice-song.js
 * @role P76-S5 D1 本地歌曲/纯音乐生成（song）：audiocpp_cli --task gen --family ace_step --model ACE-Step1.5-Turbo-q8_0（主人 2026-12-20 批准下载安装）。
 * @exports SONG_ADAPTER_IDS, ACESTEP_MODEL_ID, ACESTEP_* 限制, SONG_VERIFICATION, readSongStackStatus, buildAceStepArgs, synthesizeAceStep
 * @note 只是 text2music 歌曲生成（歌词条件 → 带人声歌曲；不带歌词 → 纯音乐）。**不是**指定音色/指定话语的歌声合成/克隆（sing 仍不提供）；
 *       不读 prompt/风格标签（ACE-Step 目录 supports.text=false），只接受 lyrics / instrumental / durationSec（已实测范围见 notes）。
 *       本地免费、不出网；只写 <DATA_HOME>/capabilities/media/；临时目录在 %TEMP%\\genzai-* 并清理；取消会中止子进程。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './audio-local.js';
import { storeArtifact, withTempDir, domainError } from './audio-media.js';
import { resolveVoicePaths, parseWavInfo } from './voice-local.js';

export const SONG_ADAPTER_IDS = Object.freeze({ song: 'local.audiocpp.song' });
export const ACESTEP_MODEL_ID = 'audiocpp-ace-step';
export const ACESTEP_FAMILY = 'ace_step';
export const ACESTEP_MIN_DURATION_SEC = 5;
export const ACESTEP_DEFAULT_DURATION_SEC = 15;
export const ACESTEP_MAX_DURATION_SEC = 60;
export const ACESTEP_MAX_LYRICS_CHARS = 1200;
export const ACESTEP_STEPS = 8;
export const ACESTEP_GUIDANCE_SCALE = 1;

/**
 * 真实本地冒烟结论（2026-12-20，主人批准下载后实测；详见 _work/P76/s5/R14-ACE.md）：
 * 权重已下载校验（6,185,468,096 B，sha256 与 HF 元数据一致），但在本机 audio.cpp 0.9.8-mr3-acemusic 上**加载阶段崩溃**：
 * Vulkan（--task gen --family ace_step --backend vulkan，带/不带 --text、--task-route、ASCII/中文歌词、纯音乐、mem_saver 等变体）
 * 均在约 4.7–6.2s 以 0xC0000409 退出、GPU 峰值约 2.29–2.34GB、stdout 停在 ace_step.planner.weights.buffer_name Vulkan0，无输出；
 * CPU 后端约 1s 也以 0xC0000409 退出。未产出任何音频 → verified 保持 false，不注册为可用。
 * 证据：_work/P76/s5/logs/smoke-ace-step-cli*.log、smoke-ace-step-cli-cpu.log、smoke-ace-step-inspect.log。
 */
export const SONG_VERIFICATION = Object.freeze({
  [ACESTEP_MODEL_ID]: Object.freeze({
    verified: false,
    attempted: true,
    at: '2026-12-20',
    evidence: '_work/P76/s5/logs/smoke-ace-step-cli.log',
    note: '真实本地冒烟失败：ACE-Step 1.5 Turbo q8_0 已下载校验，但 audio.cpp 0.9.8-mr3 在加载阶段 0xC0000409（Vulkan 约 4.7–6.2s/峰值 2.29–2.34GB；CPU 约 1s），无音频产出；不注册为可用',
  }),
});

function isFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}

/** 只读本地歌曲生成栈状态（不运行模型、不检查网络）。 */
export function readSongStackStatus({ paths = resolveVoicePaths(), now = Date.now } = {}) {
  const cliOk = isFile(paths.cliPath);
  const modelOk = isFile(paths.aceStepModel);
  const ver = SONG_VERIFICATION[ACESTEP_MODEL_ID];
  const reasons = [];
  if (!cliOk) reasons.push({ code: 'VOICE_CLI_MISSING', hint: '本机缺少 audio.cpp 运行时 audiocpp_cli.exe' });
  if (!modelOk) reasons.push({ code: 'ACESTEP_MODEL_MISSING', hint: '本机未安装 ACE-Step 1.5 Turbo q8_0 权重（需主人批准后下载）' });
  if (!ver || ver.verified !== true) {
    if (cliOk && modelOk && ver && ver.attempted === true) {
      reasons.push({ code: 'ACESTEP_SMOKE_FAILED', hint: '本机实测 ACE-Step 1.5 Turbo q8_0 在 audio.cpp 0.9.8-mr3 加载阶段 0xC0000409（Vulkan/CPU 皆然），无音频产出；不注册为可用，等上游运行时修复或主人另行决定的方案' });
    } else {
      reasons.push({ code: 'ACESTEP_NOT_VERIFIED', hint: 'ACE-Step 1.5 Turbo 尚未通过真实本地冒烟（不把“文件存在”当可用）' });
    }
  }
  const ready = reasons.length === 0;
  return {
    ok: true,
    schemaVersion: 1,
    checkedAt: new Date(now()).toISOString(),
    song: {
      state: ready ? 'ready' : 'unconfigured',
      adapter: SONG_ADAPTER_IDS.song,
      model: ACESTEP_MODEL_ID,
      format: 'wav',
      sampleRate: 48000,
      channels: 2,
      minDurationSec: ACESTEP_MIN_DURATION_SEC,
      maxDurationSec: ACESTEP_MAX_DURATION_SEC,
      defaultDurationSec: ACESTEP_DEFAULT_DURATION_SEC,
      maxLyricsChars: ACESTEP_MAX_LYRICS_CHARS,
      supports: { lyrics: true, instrumental: true, prompt: false, genre: false, mood: false, vocals: false, voiceClone: false, sing: false, streaming: false },
      limitsNote: 'text2music 歌曲生成：给 lyrics 出带人声歌曲（不带歌词即纯音乐）；不支持风格 prompt/标签（模型不读），不支持指定音色/指定话语的歌声合成（sing 未配置）',
      verified: Boolean(ver && ver.verified === true),
      evidence: ver?.evidence || '',
    },
    models: {
      [ACESTEP_MODEL_ID]: {
        label: 'ACE-Step 1.5 Turbo（本地歌曲生成 · 支持歌词）',
        state: ready ? 'ready' : 'unconfigured',
        reason: reasons.map((r) => r.hint).join('；'),
        verified: Boolean(ver && ver.verified === true),
      },
    },
    deps: { cli: cliOk, aceStepModel: modelOk },
    notes: [
      'ACE-Step 1.5 Turbo q8_0：MIT 许可，主人 2026-12-20 批准下载并已校验；但本机 audio.cpp 0.9.8-mr3 加载阶段 0xC0000409（Vulkan/CPU 皆然），真实冒烟未通过 → 保持 unconfigured，不注册为可用',
      '只是歌曲/配乐生成（song）：不是歌声合成/克隆（sing 保持未配置，不用说话或歌曲模型冒充）',
      '风格 prompt/genre/mood/vocals 不支持（模型不读 --text）；只接受 lyrics / instrumental / durationSec',
    ],
  };
}

/**
 * 构造 ACE-Step 的 audiocpp_cli 参数（纯函数，便于离线断言）。
 * Mirli 同款调用：--task gen --family ace_step --text <prompt> --lyrics <歌词> [--track-name] --duration-seconds <n> --num-inference-steps 8 --guidance-scale 1.000 --log --metrics。
 */
export function buildAceStepArgs({ paths, out, lyrics = '', instrumental = false, durationSec = ACESTEP_DEFAULT_DURATION_SEC, seed = undefined, text = '' } = {}) {
  const args = [
    '--task', 'gen', '--family', ACESTEP_FAMILY, '--model', String(paths.aceStepModel || ''),
    '--backend', String(paths.backend || 'vulkan'), '--out', out, '--log', '--metrics',
    '--num-inference-steps', String(ACESTEP_STEPS), '--guidance-scale', Number(ACESTEP_GUIDANCE_SCALE).toFixed(3),
    '--duration-seconds', Number(durationSec).toFixed(3),
  ];
  if (seed !== undefined && seed !== null) args.push('--seed', String(seed));
  // ACE-Step 目录 supports.text=false：--text 不是受支持的风格控制项，不把它当可用参数；仅在调用方显式传 text 时才附带。
  if (text) args.push('--text', String(text));
  if (!instrumental) args.push('--lyrics', String(lyrics));
  return args;
}

function oomLike(raw) {
  return /\bout of memory\b|\boom\b|failed to allocate|allocat\w* fail|insufficient (?:memory|vram)|vk_error|VK_ERROR_OUT_OF/i.test(String(raw || ''));
}

/**
 * 真实调用 ACE-Step 1.5 Turbo 生成一首（歌词或纯音乐），落 <DATA_HOME>/capabilities/media 并返回 song 结果。
 */
export async function synthesizeAceStep({
  lyrics = '', instrumental = false, durationSec = ACESTEP_DEFAULT_DURATION_SEC, seed = undefined,
  dataHome, workspaceRoot = '', paths = resolveVoicePaths(), run = runProcess, signal = null, taskId = '', now = Date.now, env = process.env, timeoutMs = 0,
} = {}) {
  const inst = instrumental === true;
  const words = String(lyrics ?? '').trim();
  if (inst) {
    if (words) throw domainError('CAPABILITY_INVALID_ARGS', 'instrumental:true（纯音乐）与 lyrics 不能同时给', '要带歌词的歌曲就去掉 instrumental；要纯音乐就只传 instrumental:true', { details: { field: 'instrumental' } });
  } else {
    if (!words) throw domainError('CAPABILITY_INVALID_ARGS', 'ACE-Step 本地歌曲生成需要歌词（lyrics），或传 instrumental:true 生成纯音乐', '给 params.lyrics 一段歌词；或 params.instrumental=true（不传 lyrics）', { details: { field: 'lyrics' } });
    if (words.length > ACESTEP_MAX_LYRICS_CHARS) throw domainError('CAPABILITY_INVALID_ARGS', `ACE-Step 本地适配器单次最多 ${ACESTEP_MAX_LYRICS_CHARS} 字歌词（收到 ${words.length} 字）`, '把歌词缩短；更长歌曲可分多次生成', { details: { field: 'lyrics' } });
  }
  const dur = durationSec === undefined || durationSec === null ? ACESTEP_DEFAULT_DURATION_SEC : Number(durationSec);
  if (!Number.isFinite(dur) || dur < ACESTEP_MIN_DURATION_SEC || dur > ACESTEP_MAX_DURATION_SEC) {
    throw domainError('CAPABILITY_INVALID_ARGS', `durationSec 必须在 ${ACESTEP_MIN_DURATION_SEC}–${ACESTEP_MAX_DURATION_SEC} 秒之间（收到 ${durationSec}）`, `省略（默认 ${ACESTEP_DEFAULT_DURATION_SEC} 秒）或传 ${ACESTEP_MIN_DURATION_SEC}–${ACESTEP_MAX_DURATION_SEC}`, { details: { field: 'durationSec' } });
  }
  if (seed !== undefined && seed !== null && (!Number.isInteger(Number(seed)) || Number(seed) < 0 || Number(seed) > 4294967295)) {
    throw domainError('CAPABILITY_INVALID_ARGS', 'seed 必须是 0–4294967295 的整数', '省略 seed 或传合法整数', { details: { field: 'seed' } });
  }
  if (!dataHome) throw domainError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '适配器装配错误');
  if (!isFile(paths.cliPath)) throw domainError('CAPABILITY_NOT_CONFIGURED', '本地歌曲生成引擎 audiocpp_cli 不存在', '请主人检查 audio.cpp 运行时路径；模型/运行时不由适配器下载');
  if (!isFile(paths.aceStepModel)) throw domainError('CAPABILITY_NOT_CONFIGURED', 'ACE-Step 1.5 Turbo 权重文件不存在（未安装）', '本适配器不自动下载权重；需主人批准下载安装后再试');

  return withTempDir({ prefix: 'genzai-song-', baseDir: os.tmpdir() }, async (tmp) => {
    const out = path.join(tmp, 'song.wav');
    const args = buildAceStepArgs({ paths, out, lyrics: inst ? '' : words, instrumental: inst, durationSec: dur, seed });
    const childEnv = { ...(env || {}), GGML_VK_VISIBLE_DEVICES: String(env?.GGML_VK_VISIBLE_DEVICES || paths.vkDevice || '1') };
    const r = await run(paths.cliPath, args, {
      timeoutMs: Math.max(1000, Number(timeoutMs) || Number(paths.songTimeoutMs) || 900000),
      signal, env: childEnv, maxOutput: 2 * 1024 * 1024,
    }) || {};
    if (r.aborted || r.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '本地歌曲生成已取消', '');
    if (r.timedOut || r.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '本地歌曲生成超时', '可缩短时长或换空一点的时段重试；不会自动重试');
    if (r.spawnError || r.code === 'AUDIO_SPAWN') throw domainError('CAPABILITY_UNAVAILABLE', '本地歌曲生成引擎无法启动（依赖程序不存在或不可执行）', '请主人检查 audio.cpp 运行时路径');
    const rawForScan = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (!r.ok) {
      if (oomLike(rawForScan)) throw domainError('CAPABILITY_UNAVAILABLE', '本地显存/内存不足，歌曲模型加载或推理失败', '关闭占用显存/内存的程序后再试，或缩短时长；原始日志已脱敏', { retryable: true });
      throw domainError('CAPABILITY_PROVIDER_ERROR', `本地歌曲生成失败（退出码 ${r.exitCode ?? '未知'}；原始输出已脱敏）`, '稍后重试；仍失败请主人查看本地歌曲生成引擎诊断', { retryable: true });
    }
    let buf = null;
    try { buf = fs.readFileSync(out); } catch { buf = null; }
    if (!buf || buf.length === 0) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地歌曲生成没有产出音频文件', '稍后重试；仍失败请主人查看本地歌曲生成引擎诊断');
    const info = parseWavInfo(buf);
    if (!info.ok) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地歌曲生成产出的文件不是有效 WAV 音频', '稍后重试；仍失败请主人查看本地歌曲生成引擎诊断');
    if (!(info.durationMs > 0)) throw domainError('CAPABILITY_PROVIDER_ERROR', '本地歌曲生成产出的是 0 秒空音频', '换一组歌词或更长的 durationSec 重试；不会自动重试');
    const ref = storeArtifact({
      dataHome, workspaceRoot, srcPath: out, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs: info.durationMs,
      provenance: { adapter: SONG_ADAPTER_IDS.song, model: ACESTEP_MODEL_ID, taskId }, prefix: 'song', now,
    });
    return {
      media: [ref],
      ...(inst ? {} : { lyrics: words }),
      instrumental: inst,
      durationMs: info.durationMs,
      _meta: { durationMs: info.durationMs, sampleRate: info.sampleRate, channels: info.channels, bytes: buf.length, elapsedMs: Number(r.elapsedMs) || 0, adapter: SONG_ADAPTER_IDS.song, model: ACESTEP_MODEL_ID, instrumental: inst, requestedDurationSec: dur },
      _usage: { unit: 'second', quantity: Math.round((info.durationMs / 1000) * 100) / 100, seconds: Math.round((info.durationMs / 1000) * 100) / 100 },
    };
  });
}
