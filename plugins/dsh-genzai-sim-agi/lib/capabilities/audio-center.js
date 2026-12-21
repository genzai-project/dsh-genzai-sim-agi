/**
 * @file lib/capabilities/audio-center.js
 * @role P76-S4 听音状态聚合（单个真源）：本地新栈（Fun-ASR-Nano/VAD/Mel-Band/MOSS/HeartTranscriptor/CAM++）+ 云端一主一备（未配置/价格未知）+ 旧栈兼容说明。
 * @exports createAudioCenter
 * @note 只读：不运行模型、不启动服务、不发请求；云端凭据只回布尔。页面（/music → hear）与 home_music status 读同一份。
 */
import { readAudioStackStatus, resolveAudioPaths, VERIFICATION } from './audio-local.js';
import { cloudAudioStatus } from './audio-cloud.js';

export function createAudioCenter({ repoRoot = '', dataHome = '', env = process.env, credentialPresence = null, fetchImpl = globalThis.fetch, run, probeDeps, now = Date.now } = {}) {
  const paths = resolveAudioPaths({ repoRoot, env });
  let cache = null;
  let cacheAt = 0;
  async function status({ force = false } = {}) {
    if (!force && cache && now() - cacheAt < 2500) return cache;
    const [local, cloud] = await Promise.all([
      readAudioStackStatus({ repoRoot, env, paths, fetchImpl, run, probeDeps, now }),
      cloudAudioStatus({ credentialPresence, checkedAt: new Date(now()).toISOString() }),
    ]);
    const value = {
      ok: true,
      schemaVersion: 1,
      checkedAt: new Date(now()).toISOString(),
      local,
      cloud: {
        ...cloud,
        pricingNote: '官方价格未核实：不填价、不估价、不调用；缺凭据时健康=unconfigured。',
        uploadPolicy: '只有主人显式选择云适配器、已核价、已启用并设额度时才上传选定的受控音频；不自动上传聊天媒体，不因本地失败自动转云。',
      },
      routing: {
        capability: 'understand_audio',
        default: local.models.asr.state === 'ready' ? { adapter: 'local.audiocpp.asr', model: 'fun-asr-nano-2512', origin: 'local', billable: false } : null,
        modeDefaults: {
          auto: 'local.audiocpp.asr', transcribe: 'local.audiocpp.asr', track: 'local.audiocpp.track', separate: 'local.audiocpp.sep',
          diarize: local.models.diarize.state === 'ready' ? 'local.moss.diarize' : null,
          music: local.models.music.state === 'ready' ? 'local.hearttranscriptor.music' : null,
        },
        fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true, localPrimary: true },
        unavailableActions: {
          diarize: local.models.diarize.state === 'ready' ? '' : '本机 MOSS 分人真机冒烟未通过/未验证；不报“已支持分说话人”。旧栈回退：video_cli listen --speakers（旧 sherpa/pyannote，若已装）。',
          music: local.models.music.state === 'ready' ? '' : '本机 HeartTranscriptor 音乐转写真机冒烟未通过/未验证；旧栈回退：home_music deep（Qwen2-Audio/CLAP，按旧配置）。',
        },
      },
      legacy: {
        videoCli: 'video_cli listen 默认 provider=auto 先试本地新栈 Fun-ASR-Nano，失败回退旧 SenseVoice/Qwen 边车；旧命令与 --provider 保留。',
        homeMusic: 'home_music status/deep/speak/stop 名称与返回形状保留；deep 在音乐新栈可用时走 understand_audio(mode=music)，否则回退旧深度听懂。',
        legacySidecars: '旧 SenseVoice/Qwen3-ASR/Qwen2-Audio 边车（<本机路径>，8765/8767）不启动、不改动；不可达时由旧入口给出原错误/回退。',
        dataReadOnly: '旧 data/video、data/music 标签/笔记/片库/缓存只读兼容，不删除不迁移。',
      },
      evidence: VERIFICATION,
    };
    cache = value; cacheAt = now();
    return value;
  }

  /** 给 home_music status / 角色摘要的紧凑版（不含路径）。 */
  async function compact({ force = false } = {}) {
    const st = await status({ force });
    const m = st.local.models;
    return {
      localDefault: st.routing.default ? `${st.routing.default.model}（本地 · 免费）` : '无（本地转写未就绪）',
      transcribe: m.asr.state, track: st.local.summary.track, separate: m.sep.state, diarize: m.diarize.state, music: m.music.state,
      deps: { ...st.local.deps },
      mirli: { reachable: st.local.mirli.reachable === true, version: st.local.mirli.version || '' },
      cloud: st.cloud.providers.map((p) => ({ id: p.id, role: p.role, state: p.state, pricingKnown: p.pricingKnown, reasons: p.reasons.map((r) => r.code) })),
      notes: st.local.notes,
      routing: { fallback: st.routing.fallback, unavailableActions: st.routing.unavailableActions },
    };
  }
  return { status, compact, paths };
}
