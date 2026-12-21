/**
 * @file lib/capabilities/video-hooks.js
 * @role P76-S4 G4-FIX：本地观影适配器 `local.video.pipeline` 的宿主钩子（health/estimate/execute/poll/cancel/settle），接入 S2 统一能力内核。
 * @exports VIDEO_ADAPTER_ID, createVideoHooks
 */
import { resolveAudioPaths, runProcess } from './audio-local.js';
import { videoStackStatus, summarizeVideo, askVideo, transcriptVideo, framesVideo } from './video-local.js';

export const VIDEO_ADAPTER_ID = 'local.video.pipeline';

function failReturned(error) {
  if (error && error.__capability === true) {
    return { status: 'failed', charged: false, error: { __capability: true, code: error.code, message: String(error.message || error.code).slice(0, 240), error: String(error.message || error.code).slice(0, 240), hint: String(error.hint || '').slice(0, 240) || undefined, details: error.details && typeof error.details === 'object' ? error.details : undefined } };
  }
  return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地观影管线失败（脱敏）', hint: '看能力状态或稍后重试' } };
}

export function createVideoHooks({ repoRoot = '', dataHome = '', workspaceRoot = '', env = process.env, paths = resolveAudioPaths({ repoRoot, env }), run = runProcess, now = Date.now } = {}) {
  const ws = workspaceRoot || paths.workspaceRoot;
  const jobs = new Map();

  async function health() {
    try {
      const st = await videoStackStatus({ repoRoot, env, paths, run });
      return { state: st.state, reasons: st.reasons || [] };
    } catch { return { state: 'unavailable', reasons: [{ code: 'VIDEO_HEALTH_ERROR', hint: '本地观影健康检查失败，请稍后重试' }] }; }
  }

  const estimate = async () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 0 });
  const settle = async () => ({ ok: true, quantity: 1, unit: 'request', settledMicros: 0, unverified: false });

  async function execute(hookCtx) {
    const taskId = String(hookCtx?.taskId || '');
    if (!taskId) return failReturned(Object.assign(new Error('缺少 taskId'), { code: 'CAPABILITY_INTERNAL', __capability: true }));
    if (!dataHome) return failReturned(Object.assign(new Error('宿主缺少 dataHome'), { code: 'CAPABILITY_INTERNAL', __capability: true }));
    const params = hookCtx.params || {};
    const mode = String(hookCtx.mode || params.mode || '');
    const ac = new AbortController();
    const job = { ac, done: false, outcome: null };
    const fn = async (signal) => {
      const common = { input: params.input, dataHome, workspaceRoot: ws, paths, run, signal, now, taskId };
      if (mode === 'summarize') return summarizeVideo({ ...common, language: String(params.language || '') });
      if (mode === 'transcript') return transcriptVideo({ ...common, language: String(params.language || '') });
      if (mode === 'ask') return askVideo({ ...common, question: String(params.question || ''), language: String(params.language || ''), maxFrames: params.maxFrames === undefined ? 1 : Math.min(1, Number(params.maxFrames) || 0), startSec: params.startSec, endSec: params.endSec });
      if (mode === 'frames') return framesVideo({ ...common, maxFrames: params.maxFrames === undefined ? 3 : params.maxFrames, startSec: params.startSec, endSec: params.endSec });
      throw Object.assign(new Error(`local.video.pipeline 不支持 mode=${mode}`), { code: 'CAPABILITY_MODE_UNSUPPORTED', hint: '支持 summarize/ask/transcript/frames', __capability: true });
    };
    job.promise = Promise.resolve().then(() => fn(ac.signal)).then((result) => {
      const { _meta, ...rest } = result || {};
      job.outcome = { kind: 'success', result: rest, meta: _meta || {} };
    }, (error) => { job.outcome = { kind: 'error', error }; }).finally(() => { job.done = true; });
    jobs.set(taskId, job);
    return { status: 'pending', pending: true, taskId, providerTaskId: taskId, pollAfterMs: 80, progress: { stage: 'running', percent: 5 } };
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地观影任务状态丢失（宿主可能已重启）', hint: '重新发起一次即可；不会扣费' } };
    if (!job.done) {
      if (task?.deadlineAt && Number(task.deadlineAt) <= now()) { try { job.ac.abort(); } catch {} }
      return { status: 'pending', providerTaskId: taskId, pollAfterMs: 80, progress: { stage: 'running', percent: 50 } };
    }
    jobs.delete(taskId);
    const out = job.outcome;
    if (out.kind === 'success') return { status: 'succeeded', result: out.result, providerUsage: { unit: 'request', quantity: 1 }, progress: { stage: 'done', percent: 100 } };
    return failReturned(out.error);
  }

  async function cancel({ task } = {}) {
    const job = jobs.get(String(task?.taskId || ''));
    if (!job) return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    try { job.ac.abort(); } catch {}
    jobs.delete(String(task.taskId));
    return { ok: true, charged: false, providerUsage: null };
  }

  return { [VIDEO_ADAPTER_ID]: { health, estimate, execute, poll, cancel, settle } };
}
