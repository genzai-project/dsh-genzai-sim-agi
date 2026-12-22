/**
 * @file lib/capabilities/song-hooks.js
 * @role P80-S5 本地歌曲生成适配器宿主钩子：把「本机 ACE-Step 1.5（ComfyUI 原生工作流，经无界工作台网关）」接到 S2 能力内核
 *       （health/estimate/execute/poll/cancel/settle）。真正的出歌仍然只经既有 createPaintService().generate({kind:'music'})，
 *       复用同一个画画单队列、同一个 GPU 租约、同一份旧作品库；完成后把产物复制进 <DATA_HOME>/capabilities/media 并登记 MediaRef。
 * @exports COMFY_SONG_ADAPTER_ID, COMFY_SONG_MODEL_ID, COMFY_SONG_LIMITS, SONG_SMOKE, createSongHooks
 * @note 免费本地、不出网（只回环访问 127.0.0.1 的网关）、不自动下载权重/工作流、不自动发送；
 *       未装配画画服务或主人关掉画画/音乐 → 适配器如实 unconfigured/disabled，不冒充可用。
 *       「真出歌」尚未在本机验证（等 lead 的 GPU 窗口）：health=ready 只代表引擎可达、可以发起生成，不代表已验过音质/人声。
 */
import path from 'node:path';
import { storeArtifact } from './audio-media.js';
import {
  capPaintError, mapPaintErrorToCapability, probePaintHealth,
} from './paint-local.js';
import { normalizePaintConfig, paintConfigFrom } from '../../../../src/paint-config.js';

export const COMFY_SONG_ADAPTER_ID = 'local.comfyui.song';
export const COMFY_SONG_MODEL_ID = 'comfyui-ace-step-1.5';
export const COMFY_SONG_LIMITS = Object.freeze({
  minDurationSec: 30, maxDurationSec: 120, defaultDurationSec: 30, maxLyricsChars: 1200,
});

/**
 * 本机真实冒烟结论：P80-S5 只做到「代码 + 离线契约」，**没有**跑真实 30 秒出歌（主人闸口：subsystems.paint.enabled=false，
 * 且真机 GPU 窗口由 lead 串行安排）。真跑一次后由 lead 在这里填 verified/at/evidence；在那之前不把「能发起」当「已验过」。
 */
export const SONG_SMOKE = Object.freeze({
  verified: false,
  at: '',
  evidence: '',
  note: '还没真出歌（画画子系统启用关闭 + GPU 窗口未开）；health=ready 仅代表引擎可达，不代表音质/人声已验收',
});

/** 网关侧错误码（paint-gateway 会把网关 code 包成 PAINT_MUSIC_<CODE>）→ 统一能力错误。 */
const MUSIC_CODE_MAP = Object.freeze({
  PAINT_MUSIC_SONG_WORKFLOW_MISSING: ['CAPABILITY_NOT_CONFIGURED', '本机 ComfyUI 用户工作流目录里没有 ACE-Step 工作流', '把 ACE-Step-1.5-文生音乐.json 放进 ComfyUI 的 user/default/workflows 后再试；不自动下载'],
  PAINT_MUSIC_AUDIO_BUSY: ['CAPABILITY_RATE_LIMITED', '已有一个音频任务在跑', '等它跑完再试（同一时间只跑一个重模型）'],
  PAINT_MUSIC_MISSING_PROMPT: ['CAPABILITY_INVALID_ARGS', '歌曲需要风格标签', '给 params.prompt（例如「温柔女声 钢琴 夜空」）'],
  PAINT_MUSIC_INVALID_DURATION: ['CAPABILITY_INVALID_ARGS', '歌曲时长超出范围', 'ACE-Step 走 10–300 秒；本适配器按画画配置收窄到 30–120 秒'],
  PAINT_MUSIC_AUDIO_MODEL_MISSING: ['CAPABILITY_UNAVAILABLE', 'ACE-Step 模型/节点未就绪', '到无界工作台资源中心确认 ACE-Step 权重与 ComfyUI 原生节点已装，重启 ComfyUI 后重试'],
  PAINT_MUSIC_SONG_WORKFLOW_INVALID: ['CAPABILITY_PROVIDER_ERROR', 'ACE-Step 工作流结构不完整', '用 ComfyUI 原生模板重新导出该工作流（需含 TextEncodeAceStepAudio1.5 / EmptyAceStep1.5LatentAudio / KSampler / VAELoader）'],
});

function mapSongError(error) {
  const code = String(error?.code || '');
  const hit = MUSIC_CODE_MAP[code];
  if (hit) {
    const [capCode, message, hint] = hit;
    return capPaintError(capCode, message, hint, { details: { localCode: code } });
  }
  return mapPaintErrorToCapability(error);
}

function failReturned(error) {
  const e = error && error.__capability === true ? error : mapSongError(error);
  return {
    status: 'failed', charged: false,
    error: {
      __capability: true, code: e.code || 'CAPABILITY_PROVIDER_ERROR',
      message: String(e.message || e.code || '').slice(0, 240), error: String(e.message || e.code || '').slice(0, 240),
      hint: String(e.hint || '').slice(0, 240) || undefined,
      retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
      ...(e.details && typeof e.details === 'object' ? { details: e.details } : {}),
    },
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * @param {{dataHome:string,workspaceRoot?:string,getPaint?:Function,getConfig?:Function,now?:Function}} options
 */
export function createSongHooks(options = {}) {
  const dataHome = String(options.dataHome || '');
  const workspaceRoot = String(options.workspaceRoot || '');
  const getPaint = typeof options.getPaint === 'function' ? options.getPaint : () => null;
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({});
  const now = options.now || Date.now;

  const jobs = new Map(); // taskId → { ac, done, outcome }

  function paintOf() { try { return getPaint(); } catch { return null; } }
  function plainConfig() { try { return paintConfigFrom(getConfig?.() ?? {}); } catch { return normalizePaintConfig({}); } }

  async function health() {
    const paint = paintOf();
    if (!paint || typeof paint.generate !== 'function') {
      return { state: 'unavailable', reasons: [{ code: 'PAINT_GATEWAY_MISSING', hint: '本地画画服务未装配（歌曲复用它的单队列与 GPU 租约）；重启 DSH 后再试' }] };
    }
    const cfg = plainConfig();
    if (cfg.musicEnabled !== true) {
      return { state: 'unconfigured', reasons: [{ code: 'PAINT_MUSIC_DISABLED', hint: '主人配置里画画子系统的音乐功能未启用（subsystems.paint.musicEnabled≠true）；未启用不会发起生成' }] };
    }
    const gateway = typeof paint._gateway === 'object' && paint._gateway ? paint._gateway : null;
    const st = await probePaintHealth({ getConfig: () => cfg, getGateway: () => gateway, gatewayUrl: cfg.gatewayUrl, now });
    if (st.state === 'ready') return { state: 'ready', reasons: [] };
    return { state: st.state === 'ready' ? 'ready' : st.state, reasons: Array.isArray(st.reasons) ? st.reasons : [] };
  }

  const estimate = async ({ params } = {}) => ({
    ok: true, quantity: clampInt(params?.durationSec, COMFY_SONG_LIMITS.minDurationSec, COMFY_SONG_LIMITS.maxDurationSec, COMFY_SONG_LIMITS.defaultDurationSec),
    unit: 'second', estimateMicros: 0,
  });

  function execute(hookCtx = {}) {
    const taskId = String(hookCtx.taskId || '');
    if (!taskId) return failReturned(capPaintError('CAPABILITY_INTERNAL', '缺少 taskId', '歌曲适配器装配错误'));
    if (!dataHome) return failReturned(capPaintError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '歌曲适配器装配错误'));
    const paint = paintOf();
    if (!paint || typeof paint.generate !== 'function') return failReturned(capPaintError('CAPABILITY_ADAPTER_DISABLED', '本地画画服务未装配（歌曲复用它的单队列）', '重启 DSH 后再试'));
    const params = hookCtx.params || {};
    if (hookCtx.model && hookCtx.model !== COMFY_SONG_MODEL_ID) {
      return failReturned(capPaintError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的本地歌曲模型', `该适配器只有 ${COMFY_SONG_MODEL_ID}`));
    }
    const instrumental = params.instrumental === true;
    const lyrics = String(params.lyrics ?? '').trim();
    if (!instrumental && !lyrics) return failReturned(capPaintError('CAPABILITY_INVALID_ARGS', 'ACE-Step 歌曲生成需要歌词，或传 instrumental:true 生成纯音乐', '给 params.lyrics；或 params.instrumental=true', { details: { field: 'lyrics' } }));
    if (lyrics.length > COMFY_SONG_LIMITS.maxLyricsChars) return failReturned(capPaintError('CAPABILITY_INVALID_ARGS', `单次最多 ${COMFY_SONG_LIMITS.maxLyricsChars} 字歌词（收到 ${lyrics.length} 字）`, '把歌词缩短；更长可分多次生成', { details: { field: 'lyrics' } }));
    const unsupported = ['genre', 'mood', 'vocals'].filter((k) => params[k] !== undefined);
    if (unsupported.length) {
      return failReturned(capPaintError('CAPABILITY_INVALID_ARGS', `本地歌曲适配器不支持参数：${unsupported.join('/')}`, '只用 params.prompt（风格标签）/ lyrics / instrumental / durationSec；风格写进 prompt', { details: { field: unsupported[0] } }));
    }
    const tags = String(params.prompt ?? params.style ?? '').trim();
    if (!tags) return failReturned(capPaintError('CAPABILITY_INVALID_ARGS', '歌曲需要风格标签（params.prompt）', '例如：温柔女声、钢琴、夜空；纯音乐也要写风格', { details: { field: 'prompt' } }));
    const rawDuration = params.durationSec === undefined || params.durationSec === null ? COMFY_SONG_LIMITS.defaultDurationSec : Number(params.durationSec);
    if (!Number.isFinite(rawDuration) || rawDuration < COMFY_SONG_LIMITS.minDurationSec || rawDuration > COMFY_SONG_LIMITS.maxDurationSec) {
      return failReturned(capPaintError('CAPABILITY_INVALID_ARGS', `durationSec 必须在 ${COMFY_SONG_LIMITS.minDurationSec}–${COMFY_SONG_LIMITS.maxDurationSec} 秒之间（收到 ${params.durationSec}）`, `省略（默认 ${COMFY_SONG_LIMITS.defaultDurationSec} 秒）或传 ${COMFY_SONG_LIMITS.minDurationSec}–${COMFY_SONG_LIMITS.maxDurationSec}`, { details: { field: 'durationSec' } }));
    }
    const durationSec = clampInt(rawDuration, COMFY_SONG_LIMITS.minDurationSec, COMFY_SONG_LIMITS.maxDurationSec, COMFY_SONG_LIMITS.defaultDurationSec);
    const job = { ac: new AbortController(), done: false, outcome: null };
    job.promise = (async () => {
      try {
        const result = await paint.generate({
          kind: 'music', prompt: tags, lyrics: instrumental ? '' : lyrics,
          instrumental, duration: durationSec, seed: 0, commandId: taskId,
        });
        const file = (result?.files || [])[0];
        if (!file?.path) throw capPaintError('CAPABILITY_PROVIDER_ERROR', '本地歌曲生成完成但没有可登记的产物', '到画画页看队列/成片；稍后重试');
        const ext = path.extname(String(file.path)).toLowerCase();
        const ref = storeArtifact({
          dataHome, workspaceRoot, srcPath: file.path, kind: 'audio',
          mime: String(file.mime || 'audio/mpeg'), ext: /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.mp3',
          durationMs: Math.round(Number(file.durationSec || 0) * 1000) || undefined,
          provenance: { adapter: COMFY_SONG_ADAPTER_ID, model: String(result?.model || ''), taskId },
          prefix: 'song', now,
        });
        job.outcome = {
          kind: 'success',
          result: {
            media: [ref],
            ...(instrumental ? {} : { lyrics }),
            instrumental,
            ...(ref.durationMs ? { durationMs: ref.durationMs } : {}),
            prompt: tags,
          },
          usage: { unit: 'second', quantity: Math.round(((ref.durationMs || 0) / 1000) * 100) / 100 },
        };
      } catch (error) {
        job.outcome = { kind: 'error', error: mapSongError(error) };
      } finally { job.done = true; }
    })();
    jobs.set(taskId, job);
    return {
      status: 'pending', pending: true, taskId, providerTaskId: taskId, pollAfterMs: 120,
      progress: { stage: 'queued', percent: 2 },
      timeoutMs: 30 * 60 * 1000,
    };
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地歌曲任务状态丢失（宿主可能已重启）；免费本地，重新发起一次即可', hint: '重新发起一次；旧产物仍在作品库' } };
    if (job.done) {
      jobs.delete(taskId);
      const out = job.outcome;
      if (out && out.kind === 'success') return { status: 'succeeded', result: out.result, providerUsage: out.usage || null, progress: { stage: 'done', percent: 100 } };
      return failReturned(out?.error || capPaintError('CAPABILITY_PROVIDER_ERROR', '本地歌曲生成失败'));
    }
    if (task?.deadlineAt && Number(task.deadlineAt) <= now()) {
      try { job.ac.abort(); } catch {}
    }
    let running = false;
    let percent;
    const paint = paintOf();
    try {
      const list = paint && typeof paint.listJobs === 'function' ? paint.listJobs(100) : [];
      const found = (Array.isArray(list) ? list : []).find((j) => j && j.commandId === taskId);
      running = Boolean(found && found.status === 'running');
      if (running && Number(found.progress) > 0) {
        const raw = Number(found.progress);
        percent = Math.max(1, Math.min(99, Math.round(raw <= 1 ? raw * 100 : raw)));
      }
    } catch { /* 进度只是装饰，失败不影响轮询 */ }
    return { status: 'pending', providerTaskId: taskId, pollAfterMs: 120, progress: { stage: running ? 'running' : 'queued', ...(percent !== undefined ? { percent } : {}) } };
  }

  async function cancel({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    if (job.done) { jobs.delete(taskId); return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已经结束，取消不了' } }; }
    try { job.ac.abort(); } catch {}
    let paint = null; try { paint = paintOf(); } catch {}
    try {
      const list = paint && typeof paint.listJobs === 'function' ? paint.listJobs(100) : [];
      const found = (Array.isArray(list) ? list : []).find((j) => j && j.commandId === taskId);
      if (found && found.status === 'queued' && typeof paint.cancel === 'function') paint.cancel(found.id);
    } catch { /* 排队中已开跑就交给既有「放弃」语义 */ }
    jobs.delete(taskId);
    return { ok: true, charged: false, providerUsage: null };
  }

  const settle = async ({ providerUsage } = {}) => ({
    ok: true, quantity: Number(providerUsage?.quantity) || 0,
    unit: 'second', settledMicros: 0, unverified: false,
  });

  return {
    [COMFY_SONG_ADAPTER_ID]: { health, estimate, execute, poll, cancel, settle },
  };
}
