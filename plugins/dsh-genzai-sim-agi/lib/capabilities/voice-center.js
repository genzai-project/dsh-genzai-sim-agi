/**
 * @file lib/capabilities/voice-center.js
 * @role P76-S5 发声状态唯一聚合（只读）：本地说话 VoxCPM2 ready / 唱与歌未配置（不冒充）/ 云端一主一备（MiniMax 主、火山引擎备选）。
 * @exports createVoiceCenter
 * @note 不运行模型、不启动服务、不发任何网络请求；凭据只回已配置/未配置；不含本机绝对路径与密钥。
 *       P76-FIX S3：火山备选的凭据（AppID/AccessKey/音色 ID，DPAPI 加密在 <DATA_HOME>/state/voice-cloud.json）
 *       现在由新架构适配器 cloud.volcengine.tts 与发声页主人配置接口正式管理；这里读取同一份文件判断 ready/unconfigured。
 */
import path from 'node:path';
import { resolveVoicePaths, readVoiceStackStatus } from './voice-local.js';
import { readSongStackStatus, SONG_ADAPTER_IDS, ACESTEP_MODEL_ID } from './voice-song.js';
import {
  VOICE_ADAPTER_IDS, MINIMAX_TTS_MODELS, VOLC_TTS_MODEL_ID, VOLC_TTS_UNIT_PRICE_MICROS,
} from './voice-hooks.js';
import { readVoiceCloudSettings, voiceCloudFile } from '../../../../src/voice-cloud-config.js';

// P80-S5：song 的新引擎（ACE-Step 1.5 走 ComfyUI，复用画画单队列/GPU 租约）——状态由宿主注入的 comfySongProbe 提供。
const COMFY_SONG_ADAPTER_ID = 'local.comfyui.song';
const COMFY_SONG_MODEL_ID = 'comfyui-ace-step-1.5';
const COMFY_SONG_LIMITS = Object.freeze({ minDurationSec: 30, maxDurationSec: 120, maxLyricsChars: 1200 });
const COMFY_SONG_SUPPORTS = Object.freeze({
  lyrics: true, instrumental: true, prompt: true, genre: false, mood: false,
  vocals: false, voiceClone: false, sing: false, streaming: false,
});

export function createVoiceCenter({ repoRoot = '', dataHome = '', env = process.env, credentialPresence = null, readVolcSettings = null, comfySongProbe = null, now = Date.now } = {}) {
  const paths = resolveVoicePaths({ repoRoot, env });
  let cache = null;
  let cacheAt = 0;
  async function status({ force = false } = {}) {
    if (!force && cache && now() - cacheAt < 2500) return cache;
    const local = readVoiceStackStatus({ paths, now });
    const songStack = readSongStackStatus({ paths, now });
    // P80-S5：song 的新引擎 = local.comfyui.song（ACE-Step 1.5 走 ComfyUI，复用画画单队列）。
    // 只有宿主注入了 comfySongProbe（lib/index.js 一行接线）才读它；未接线时行为与 P76 完全一致，不冒充。
    let comfySong = null;
    if (typeof comfySongProbe === 'function') {
      try {
        const probed = await comfySongProbe();
        const state = String(probed?.state || '');
        comfySong = {
          adapter: COMFY_SONG_ADAPTER_ID, model: COMFY_SONG_MODEL_ID,
          state: state === 'ready' ? 'ready' : (state === 'unavailable' ? 'unavailable' : 'unconfigured'),
          reasons: Array.isArray(probed?.reasons) ? probed.reasons : [],
          verified: false,
          note: 'ready 只代表网关/ComfyUI 可达、ACE-Step 工作流在用户工作流目录；本机真出歌尚未验收',
        };
      } catch { comfySong = null; }
    }
    const comfySongReady = comfySong?.state === 'ready';
    const legacySongReady = songStack.song.state === 'ready';
    const songReady = comfySongReady || legacySongReady;
    let minimaxConfigured = false;
    try { minimaxConfigured = typeof credentialPresence === 'function' ? Boolean(await credentialPresence('MINIMAX_API_KEY')) : false; } catch { minimaxConfigured = false; }
    let volcConfigured = false;
    const readVolc = typeof readVolcSettings === 'function'
      ? readVolcSettings
      : () => readVoiceCloudSettings(voiceCloudFile(path.join(dataHome, 'state')));
    try { volcConfigured = Boolean(readVolc()?.configured); } catch { volcConfigured = false; }
    const value = {
      ok: true,
      schemaVersion: 1,
      checkedAt: new Date(now()).toISOString(),
      local: {
        speak: { ...local.speak, label: '本地说话（VoxCPM2 · 免费 · 默认音色）' },
        song: { ...songStack.song, label: '本地歌曲生成（ACE-Step 1.5 Turbo · 免费）' },
        models: local.models,
        songModels: songStack.models,
        depsReady: { cli: Boolean(local.deps.cli), model: Boolean(local.deps.voxcpm2Model) },
        notes: local.notes,
      },
      sing: {
        state: 'unconfigured',
        adapters: [],
        reason: 'sing（把指定话语用指定音色唱出来/歌声合成）仍没有已验活的适配器；ACE-Step 是 text2music 歌曲生成（归 song），说话 TTS 与歌曲模型都不能冒充歌声合成',
        hint: '要生成带歌词的歌曲/纯音乐请用 capability=song（本地 ACE-Step 1.5 Turbo）；指定音色/参考唱段的歌声合成/克隆当前版本不做',
      },
      song: comfySongReady ? {
        state: 'ready',
        engine: 'ace-step-1.5-comfyui',
        adapters: [{
          id: COMFY_SONG_ADAPTER_ID, displayName: '本地歌曲生成 · ACE-Step 1.5（ComfyUI 原生工作流）', model: COMFY_SONG_MODEL_ID,
          state: 'ready', origin: 'local', billable: false, format: 'mp3/flac',
          maxDurationSec: COMFY_SONG_LIMITS.maxDurationSec, minDurationSec: COMFY_SONG_LIMITS.minDurationSec,
          maxLyricsChars: COMFY_SONG_LIMITS.maxLyricsChars, supports: COMFY_SONG_SUPPORTS,
        }],
        reason: '',
        hint: '用 home_capability run capability=song：params.tags 写风格（如「温柔女声 钢琴 夜空」）、params.lyrics 给歌词；纯音乐传 instrumental:true；durationSec 30–120 秒。只返回音频 MediaRef，不自动发送',
        supports: COMFY_SONG_SUPPORTS,
        verified: false,
        note: '引擎可达（网关 + ComfyUI 在线，ACE-Step 工作流在用户工作流目录）；本机真出歌尚未验收，等 lead 的 GPU 窗口',
        notes: ['ACE-Step 1.5 走 ComfyUI 原生工作流（audio-local.js generateSong），复用画画单队列与 GPU 租约；不下载权重'],
      } : {
        // P80-FIX：有 ComfyUI/ACE-Step 探针时，即使未就绪也用它自己的原因；
        // 不能回落到旧 audio.cpp 的“加载崩溃”原因，那会把两台不同引擎混为一谈。
        state: comfySong ? comfySong.state : songStack.song.state,
        adapters: songReady ? [{
          id: SONG_ADAPTER_IDS.song, displayName: '本地歌曲生成 · ACE-Step 1.5 Turbo（audio.cpp）', model: ACESTEP_MODEL_ID,
          state: 'ready', origin: 'local', billable: false, format: songStack.song.format,
          maxDurationSec: songStack.song.maxDurationSec, minDurationSec: songStack.song.minDurationSec,
          maxLyricsChars: songStack.song.maxLyricsChars, supports: songStack.song.supports,
        }] : [],
        reason: songReady ? '' : (comfySong
          ? (String(comfySong.reasons?.[0]?.hint || comfySong.reasons?.[0]?.message || '').slice(0, 240)
            || 'ACE-Step 走 ComfyUI 新引擎；需要先在开关页打开画画，并启动本机画画服务')
          : ((songStack.deps.aceStepModel && songStack.deps.cli)
            ? '权重已安装，但本机 audio.cpp 运行时冒烟失败（加载阶段崩溃，未产出音频）；歌唱/歌曲暂不可用，未注册为可用'
            : '没有已注册的歌曲/纯音乐生成适配器；本机没有可用的歌曲/纯音乐模型（不自动下载）')),
        hint: songReady
          ? '用 home_capability run capability=song：params.lyrics 给歌词生成带人声歌曲（省略 lyrics / instrumental:true 为纯音乐），可传 durationSec（5–60 秒）；只生成音频 MediaRef，不自动发送'
          : ((songStack.deps.aceStepModel && songStack.deps.cli)
            ? 'ACE-Step 1.5 Turbo q8_0 权重已下载校验并保留，但本机 audio.cpp 0.9.8-mr3 加载阶段 0xC0000409（Vulkan/CPU 皆然）没有产出音频；等上游运行时修复或主人另行决定（不擅自再下载其他模型）'
            : '本地候选（ACE-Step 1.5 Turbo 等）需主人确认许可/显存后安装并通过真实冒烟；MiniMax 音乐生成 API 自 2026-08-20 起不再面向新用户开放，未接入'),
        supports: songStack.song.supports,
        verified: songStack.song.verified,
        notes: comfySong ? [] : songStack.notes,
      },
      cloud: {
        providers: [
          {
            id: VOICE_ADAPTER_IDS.minimax, role: 'primary', registered: true, state: minimaxConfigured ? 'ready' : 'unconfigured',
            pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false,
            configurable: false, credentialRef: 'MINIMAX_API_KEY',
            models: Object.entries(MINIMAX_TTS_MODELS).map(([id, v]) => ({ id, unitPriceMicros: v.unitPriceMicros, unit: 'char' })),
            reasons: minimaxConfigured ? [] : [{ code: 'MINIMAX_CREDENTIAL_MISSING', hint: 'DSH 凭据里没有 MINIMAX_API_KEY；未配置不会发起任何云端请求' }],
          },
          {
            id: VOICE_ADAPTER_IDS.volcengine, role: 'backup', registered: true, state: volcConfigured ? 'ready' : 'unconfigured',
            pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false,
            configurable: true,
            models: [{ id: VOLC_TTS_MODEL_ID, unitPriceMicros: VOLC_TTS_UNIT_PRICE_MICROS, unit: 'char' }],
            reasons: volcConfigured ? [] : [{ code: 'VOLC_TTS_NOT_CONFIGURED', hint: '火山备选未配置：在发声页填写 AppID / AccessKey / 音色 ID（保存在本机加密配置）；未配置不会发起任何云端请求' }],
          },
        ],
        music: {
          state: 'unavailable',
          reason: 'MiniMax 音乐生成/歌词生成 API 自 2026-08-20 起不再面向新用户提供服务（历史付费用户可继续）；未注册云歌曲适配器',
        },
        pricingNote: '云端价格按官方公开价目页核实（2026-12-20）：MiniMax speech-2.8-hd 3.50 元/万字符、speech-2.8-turbo 2.00 元/万字符；火山声音复刻 2.0 后付费 3 元/万字符。付费适配器默认永远不会被自动选中，需主人显式选择 + 设三档额度 + 启用；未真实调用付费云。',
        uploadPolicy: '只上传要合成的文本；不自动上传聊天记录/用户音频；不自动发送到 QQ/微信/手机。',
      },
      songComfy: comfySong,
      routing: {
        capability: 'speak',
        default: local.speak.state === 'ready' ? { adapter: VOICE_ADAPTER_IDS.local, model: local.speak.model, origin: 'local', billable: false } : null,
        sing: null,
        song: comfySongReady
          ? { adapter: COMFY_SONG_ADAPTER_ID, model: COMFY_SONG_MODEL_ID, origin: 'local', billable: false }
          : (legacySongReady ? { adapter: SONG_ADAPTER_IDS.song, model: ACESTEP_MODEL_ID, origin: 'local', billable: false } : null),
        fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true, localPrimary: true, paidNeedsExplicitOwner: true },
      },
      // 旧入口/旧本地语音包只保留为 QQ/微信发送与旧工具面的内部后端；发声页不再展示、不再依赖旧兼容面板。
      legacy: {
        paintMusic: 'paint_music 名称/参数/旧返回形状保留，仍走原画画单队列、GPU 租约与旧作品数据（兼容实现，未改行为）；新统一入口的 song 走本地 ACE-Step 1.5（audio.cpp CLI 为旧候选，ComfyUI 原生工作流为新的本地引擎，同样复用画画单队列/租约）；sing 仍无已验适配器。',
        homeMusicSpeak: 'home_music 的 speak/tts 作为旧朗读/发送入口的内部后端保留；不自动切付费云、不自动发送；不属发声页新架构。',
        voicePacks: '旧本地语音包（voice-local）只在 QQ/微信旧发送链路内部使用（目录/状态/启停接口保留、不迁移、不删除）；发声页不再展示或调用；旧云端语音包（voice-cloud pack）不再作为云端发声路径，云端发声只走 cloud.minimax.tts / cloud.volcengine.tts 适配器。',
        voiceCloud: '火山引擎凭据（AppID/AccessKey/音色 ID）沿用 <DATA_HOME>/state/voice-cloud.json（DPAPI 加密），由新架构适配器 cloud.volcengine.tts 与发声页主人配置接口正式管理；QQ/微信旧发送链路读同一份，不产生第二份凭据。',
      },
      noAutoSend: '音频只作为能力结果 MediaRef 返回（落 <DATA_HOME>/capabilities/media）；发送仍走既有手工/交付接口与审批。',
    };
    cache = value; cacheAt = now();
    return value;
  }
  async function compact({ force = false } = {}) {
    const st = await status({ force });
    return {
      speak: { local: st.local.speak.state, model: st.local.speak.model, format: st.local.speak.format, maxInputChars: st.local.speak.maxInputChars },
      sing: st.sing.state, song: st.song.state, songAdapter: st.song.adapters[0]?.id || null,
      songEngine: st.songComfy ? 'comfyui' : 'audiocpp',
      songComfy: st.songComfy ? st.songComfy.state : null,
      cloud: st.cloud.providers.map((p) => ({ id: p.id, role: p.role, state: p.state, pricingKnown: p.pricingKnown })),
      cloudMusic: st.cloud.music.state,
      fallback: st.routing.fallback,
    };
  }
  return { status, compact, paths };
}
