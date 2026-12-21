/**
 * @file lib/capabilities/audio-hooks.js
 * @role P76-S4 本地听音适配器的宿主钩子：把 audio-local 的真实调用接到 S2 能力内核（health/estimate/execute/poll/cancel/settle）。
 * @exports AUDIO_ADAPTER_IDS, createAudioHooks, AUDIO_LOCAL_ADAPTER_IDS
 * @note execute 启动任务后立即返回 pending（由 poll 推进），这样 home_capability cancel 能真正中止本地子进程；免费本地 estimate=0。
 */
import {
  resolveAudioPaths, readAudioStackStatus, transcribeFile, separateFile, trackFile, diarizeFile, musicFile,
  runProcess, VERIFICATION,
} from './audio-local.js';

export const AUDIO_ADAPTER_IDS = Object.freeze({
  asr: 'local.audiocpp.asr',
  track: 'local.audiocpp.track',
  sep: 'local.audiocpp.sep',
  diarize: 'local.moss.diarize',
  music: 'local.hearttranscriptor.music',
});
export const AUDIO_LOCAL_ADAPTER_IDS = Object.freeze(Object.values(AUDIO_ADAPTER_IDS));

function failReturned(error) {
  const e = error && error.__capability === true ? error : null;
  if (e) {
    return {
      status: 'failed', charged: false,
      error: { __capability: true, code: e.code, message: String(e.message || e.code).slice(0, 240), error: String(e.message || e.code).slice(0, 240), hint: String(e.hint || '').slice(0, 240) || undefined, retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined, details: e.details && typeof e.details === 'object' ? e.details : undefined },
    };
  }
  return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地听音适配器失败（脱敏）', hint: '看听音页本地栈状态或稍后重试' } };
}

function stripped(result) {
  if (!result || typeof result !== 'object') return result;
  const { _meta, ...rest } = result;
  return rest;
}

function usageOf(meta) {
  const sec = Math.max(0, Number(meta?.durationMs) || 0) / 1000;
  return { unit: 'second', quantity: sec, seconds: sec };
}

/**
 * @param {{repoRoot?:string,dataHome:string,workspaceRoot?:string,env?:object,paths?:object,run?:Function,now?:Function,fetchImpl?:Function,probeDeps?:Function,defaultLanguage?:Function}} options
 *        defaultLanguage: P76-FIX 听写默认语言 getter（读已保存的 music.language：auto/zh/en/ja/ko/yue）。
 *        只在调用方没有显式传 params.language 时作为 Fun-ASR-Nano 的默认语言；显式参数优先。
 *        不支持的语言仍由 transcribeWav 明确报错（不静默降级、不自动转云）。
 */
export function createAudioHooks(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || '';
  const paths = options.paths || resolveAudioPaths({ repoRoot, env });
  const workspaceRoot = options.workspaceRoot || paths.workspaceRoot;
  const dataHome = String(options.dataHome || '');
  const run = options.run || runProcess;
  const now = options.now || Date.now;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const probeDeps = options.probeDeps;
  const defaultLanguage = typeof options.defaultLanguage === 'function' ? options.defaultLanguage : () => '';
  let stackCache = null;
  let stackAt = 0;

  async function stack(force = false) {
    if (!force && stackCache && now() - stackAt < 2000) return stackCache;
    stackCache = await readAudioStackStatus({ repoRoot, env, paths, run, probeDeps: probeDeps || undefined, fetchImpl, now });
    stackAt = now();
    return stackCache;
  }

  function healthFrom(flag, describe) {
    return async () => {
      const st = await stack();
      const state = flag(st);
      if (state === 'ready') return { state: 'ready', reasons: [] };
      return { state: 'unconfigured', reasons: describe(st) };
    };
  }
  const healthAsr = (st) => (st.models.asr.state === 'ready' && st.summary.track === 'ready' ? 'ready' : 'unconfigured');
  const healthTrack = (st) => (st.summary.track === 'ready' ? 'ready' : 'unconfigured');
  const healthSep = (st) => (st.models.sep.state === 'ready' ? 'ready' : 'unconfigured');

  const jobs = new Map();

  function startJob(taskId, fn) {
    const ac = new AbortController();
    const job = { ac, done: false, outcome: null };
    job.promise = Promise.resolve().then(() => fn(ac.signal)).then((result) => {
      job.outcome = { kind: 'success', result: stripped(result), meta: result?._meta || {} };
    }, (error) => { job.outcome = { kind: 'error', error }; }).finally(() => { job.done = true; });
    jobs.set(taskId, job);
    return job;
  }

  async function executeFor(kind, hookCtx) {
    if (!dataHome) return failReturned(Object.assign(new Error('宿主缺少 dataHome'), { code: 'CAPABILITY_INTERNAL', __capability: true, hint: '听音适配器装配错误' }));
    const taskId = String(hookCtx.taskId || '');
    if (!taskId) return failReturned(Object.assign(new Error('缺少 taskId'), { code: 'CAPABILITY_INTERNAL', __capability: true }));
    const params = hookCtx.params || {};
    const adapterId = Object.values(AUDIO_ADAPTER_IDS).find((id) => id === hookCtx.manifest?.id) || kind;
    const fn = async (signal) => {
      const common = { input: params.input, dataHome, workspaceRoot, paths, run, signal, now, taskId, log: () => {} };
      if (kind === 'asr') {
        if (hookCtx.model !== 'fun-asr-nano-2512') throw Object.assign(new Error('未知的本地转写模型'), { code: 'CAPABILITY_ADAPTER_NOT_FOUND', __capability: true });
        let language = String(params.language ?? '').trim();
        if (!language) { try { language = String(defaultLanguage() || '').trim(); } catch { language = ''; } }
        return transcribeFile({ ...common, language: language || 'auto' });
      }
      if (kind === 'track') return trackFile(common);
      if (kind === 'sep') return separateFile(common);
      if (kind === 'diarize') return diarizeFile({ ...common, language: String(params.language || '') });
      if (kind === 'music') return musicFile({ ...common, question: String(params.question || '') });
      throw Object.assign(new Error('未知的本地听音适配器'), { code: 'CAPABILITY_INTERNAL', __capability: true });
    };
    startJob(taskId, fn);
    return { status: 'pending', pending: true, taskId, providerTaskId: taskId, pollAfterMs: 80, progress: { stage: 'running', percent: 5 } };
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地听音任务状态丢失（宿主可能已重启）', hint: '重新发起一次即可；不会扣费' } };
    if (!job.done) {
      // 任务超时（内核 deadlineAt 已到）时中止子进程，避免后台残留。
      if (task?.deadlineAt && Number(task.deadlineAt) <= now()) {
        try { job.ac.abort(); } catch {}
        return { status: 'pending', providerTaskId: taskId, pollAfterMs: 80 };
      }
      return { status: 'pending', providerTaskId: taskId, pollAfterMs: 80, progress: { stage: 'running', percent: 50 } };
    }
    jobs.delete(taskId);
    const out = job.outcome;
    if (out.kind === 'success') {
      return { status: 'succeeded', result: out.result, providerUsage: usageOf(out.meta), progress: { stage: 'done', percent: 100 } };
    }
    return failReturned(out.error);
  }

  async function cancel({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    try { job.ac.abort(); } catch {}
    jobs.delete(taskId);
    return { ok: true, charged: false, providerUsage: null };
  }

  const estimate = async () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 0 });
  const settle = async ({ task } = {}) => ({ ok: true, quantity: Math.max(0, Number(task?.estimateMicros) || 0) > 0 ? 1 : 1, unit: 'second', settledMicros: 0, unverified: false });

  return {
    [AUDIO_ADAPTER_IDS.asr]: { health: healthFrom(healthAsr, (st) => [{ code: 'LOCAL_ASR_NOT_CONFIGURED', hint: st.models.asr.reason || 'Fun-ASR-Nano / audiocpp_cli / ffmpeg 缺失或未验证' }]), estimate, execute: (ctx) => executeFor('asr', ctx), poll, cancel, settle },
    [AUDIO_ADAPTER_IDS.track]: { health: healthFrom(healthTrack, (st) => [{ code: 'FFMPEG_NOT_CONFIGURED', hint: st.summary.track === 'ready' ? '' : 'ffmpeg/ffprobe 缺失（音轨抽取不可用）' }]), estimate, execute: (ctx) => executeFor('track', ctx), poll, cancel, settle },
    [AUDIO_ADAPTER_IDS.sep]: { health: healthFrom(healthSep, (st) => [{ code: 'LOCAL_SEP_NOT_CONFIGURED', hint: st.models.sep.reason || 'Mel-Band RoFormer / audiocpp_cli / ffmpeg 缺失或未验证' }]), estimate, execute: (ctx) => executeFor('sep', ctx), poll, cancel, settle },
    [AUDIO_ADAPTER_IDS.diarize]: {
      health: async () => {
        const v = VERIFICATION['moss-transcribe-diarize'];
        if (v.verified) { const st = await stack(); return st.models.diarize.state === 'ready' ? { state: 'ready', reasons: [] } : { state: 'unconfigured', reasons: [{ code: 'MOSS_NOT_READY', hint: st.models.diarize.reason || 'MOSS 侧车依赖未就绪' }] }; }
        return { state: 'unconfigured', reasons: [{ code: 'MOSS_NOT_VERIFIED', hint: 'MOSS-Transcribe-Diarize 真机冒烟未通过/未验证，不报“已支持分说话人”；可先用转写或旧栈' }] };
      },
      estimate, execute: (ctx) => executeFor('diarize', ctx), poll, cancel, settle,
    },
    [AUDIO_ADAPTER_IDS.music]: {
      health: async () => {
        const v = VERIFICATION['hearttranscriptor'];
        if (v.verified) { const st = await stack(); return st.models.music.state === 'ready' ? { state: 'ready', reasons: [] } : { state: 'unconfigured', reasons: [{ code: 'HEART_NOT_READY', hint: st.models.music.reason || 'HeartTranscriptor 侧车依赖未就绪' }] }; }
        return { state: 'unconfigured', reasons: [{ code: 'HEART_NOT_VERIFIED', hint: 'HeartTranscriptor 真机冒烟未通过/未验证，不报“已支持音乐转写”；音乐理解可回退旧 home_music 深度听懂' }] };
      },
      estimate, execute: (ctx) => executeFor('music', ctx), poll, cancel, settle,
    },
  };
}
