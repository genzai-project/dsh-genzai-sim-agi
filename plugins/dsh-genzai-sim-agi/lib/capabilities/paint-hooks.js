/**
 * @file lib/capabilities/paint-hooks.js
 * @role P76-S6 画画适配器宿主钩子：本地 ComfyUI（R17，image+video，免费）+ DSH MiniMax H3（R18/R19，video，按秒付费）。
 * @exports createPaintHooks, PAINT_ADAPTER_IDS, PAINT_DECLARED_SOURCES
 * @note 本地：所有出图/出片仍只经既有 createPaintService().generate（单队列/GPU 租约/降档重试/旧作品库原文件不动），
 *       完成后把产物复制进 <DATA_HOME>/capabilities/media 并登记 MediaRef + 统一作品索引（source/originTaskId）。
 *       DSH：只经宿主 ctx.get('tools').execute 调 dsh-video-forge 的 video_generate/video_status；GENZAI 不读 MINIMAX_API_KEY 明文，
 *       付费先过内核估价→原子占额→调用；H3 不可取消（manifest cancel:'none' → CAPABILITY_NOT_CANCELABLE），超时/失败保守结算。
 *       不启动/不重启任何服务；健康检查只读（不调用视频生成工具）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizePaintConfig, paintConfigFrom } from '../../../../src/paint-config.js';
import { matchPricing } from '../../../../src/capabilities/pricing.js';
import { storeArtifact } from './audio-media.js';
import { resolveMediaRef } from './audio-media.js';
import { resolvePaintInput } from './paint-media.js';
import {
  PAINT_LOCAL_ADAPTER_ID,
  capPaintError, mapPaintErrorToCapability, validateLocalImageParams, validateLocalVideoParams,
  resolveLocalReferences, persistPaintFiles, probePaintHealth,
} from './paint-local.js';
import {
  DSH_VIDEO_ADAPTER_ID, DSH_VIDEO_MODELS, normalizeDshResolution, normalizeDshToolResult, makeDshCallId,
  buildDshVideoGenerateArgs, extractDshArtifactPath, classifyDshFailureMessage, sanitizeDshMessage,
  dshVideoEstimate, dshVideoSettle,
} from './paint-dsh.js';
// P80-S5：本地歌曲生成（ACE-Step 1.5 走 ComfyUI）复用同一个画画队列/GPU 租约，所以并进 paintHooks 一起装配，
// 不新增 adapterHooks 的第 4 个 key（见 P80 计划 §5.3）。
import { createSongHooks } from './song-hooks.js';

export const PAINT_ADAPTER_IDS = Object.freeze({ local: PAINT_LOCAL_ADAPTER_ID, dshVideo: DSH_VIDEO_ADAPTER_ID });

/** 尚未注册为可调用适配器的候选来源（价格未核实/无凭据）：只给页面只读状态用，不在 home_capability 候选里、零请求。 */
export const PAINT_DECLARED_SOURCES = Object.freeze([
  Object.freeze({
    id: 'dsh.imagegen.muzeai', capability: 'image', origin: 'dsh', displayName: 'DSH 生图 · MuzeAI 中转（图像生成）',
    state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'image', currency: 'CNY',
    hint: 'DSH 已配 IMAGE_GEN_MUZEAI_API_KEY 与 image_generate 工具，但 MuzeAI 中转（api.muzeai.top）没有可核实的官方单价/计费口径 → 未注册为可调用适配器、价格未知不放行、零真实请求。请主人核实价目后再接入。',
  }),
  Object.freeze({
    id: 'cloud.volcengine.seedance', capability: 'video', origin: 'cloud', displayName: '火山方舟 · Seedance（云端备选）',
    state: 'unconfigured', code: 'NOT_CONFIGURED', billable: true, unit: 'second', currency: 'CNY',
    hint: '备选骨架未启用：DSH 凭据里没有 ARK_API_KEY；官方 Seedance 按 token 计价（随分辨率/时长/宽高比变化），尚未核实入库；未配置/未核价不发起任何请求。',
  }),
  Object.freeze({
    id: 'cloud.aliyun.wanx', capability: 'image', origin: 'cloud', displayName: '阿里云百炼 · 通义万相（云端备选）',
    state: 'unconfigured', code: 'NOT_CONFIGURED', billable: true, unit: 'image', currency: 'CNY',
    hint: '备选骨架未启用：没有已配置的百炼生图凭据（如 DASHSCOPE_API_KEY），官方价目未核实入库；未配置/未核价不发起任何请求。',
  }),
]);

function capError(code, message, hint = '', extra = {}) {
  const e = new Error(String(message || code).slice(0, 240));
  e.__capability = true;
  e.code = code;
  if (hint) e.hint = String(hint).slice(0, 240);
  Object.assign(e, extra);
  return e;
}

/** 适配器返回的失败信封（charged:false 才代表可证未到达供应商/未计费）。 */
function failReturned(error, { charged = undefined, providerUsage = undefined } = {}) {
  const e = error && error.__capability === true ? error : capError('CAPABILITY_PROVIDER_ERROR', '画画适配器失败（脱敏）', '稍后重试，或查看画画状态后换本地/其他适配器');
  const flag = e.charged === false || e.charged === true ? e.charged : charged;
  return {
    status: 'failed',
    ...(flag === false ? { charged: false } : {}),
    ...(providerUsage ? { providerUsage } : {}),
    error: {
      __capability: true, code: e.code || 'CAPABILITY_PROVIDER_ERROR',
      message: String(e.message || e.code || '').slice(0, 240), error: String(e.message || e.code || '').slice(0, 240),
      hint: String(e.hint || '').slice(0, 240) || undefined,
      retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
      ...(e.details && typeof e.details === 'object' ? { details: e.details } : {}),
    },
  };
}

/**
 * 子模式解析：顶层 mode 缺省时路由器填 't2v'；若调用方把 mode 放在 params.mode（契约 §3.1 的 video 参数）则以 params.mode 为准；
 * 两处都显式给出且不一致 → CAPABILITY_INVALID_ARGS（不猜）。
 */
function resolveSubMode(hookCtx, params) {
  const top = String(hookCtx?.mode || 't2v');
  const inner = params && params.mode !== undefined ? String(params.mode) : '';
  if (inner && inner !== top) {
    if (top === 't2v') return inner;
    throw capError('CAPABILITY_INVALID_ARGS', `顶层 mode=${top} 与 params.mode=${inner} 不一致`, '只传一个 mode（推荐顶层 mode；video 的 params.mode 也接受）');
  }
  return inner || top;
}

/**
 * @param {{repoRoot?:string,dataHome:string,workspaceRoot?:string,env?:object,now?:Function,getConfig?:Function,getPaint?:Function,
 *          ctx?:object,toolsService?:object,credentialPresence?:Function,pollThrottleMs?:number,videoTimeoutMs?:number,
 *          submitGraceMs?:number}} options
 */
export function createPaintHooks(options = {}) {
  const dataHome = String(options.dataHome || '');
  const repoRoot = String(options.repoRoot || '');
  const env = options.env || process.env;
  const workspaceRoot = String(options.workspaceRoot || env.GENZAI_WORKSPACE_ROOT || (repoRoot ? path.resolve(repoRoot, '..') : '') || '');
  const now = options.now || Date.now;
  const getConfig = options.getConfig || (() => ({}));
  const getPaint = options.getPaint || (() => null);
  const credentialPresence = options.credentialPresence || (async () => false);
  const pollThrottleMs = Math.max(0, Math.min(60000, Number(options.pollThrottleMs ?? 2500) || 0));
  const videoTimeoutMs = Math.max(1000, Number(options.videoTimeoutMs) || 25 * 60 * 1000);
  const submitGraceMs = Math.max(0, Number(options.submitGraceMs ?? 5000) || 0);

  function plainConfig() {
    try { return paintConfigFrom(getConfig?.() ?? {}); } catch { return normalizePaintConfig({}); }
  }
  function gatewayOf() {
    try { const p = getPaint?.(); return p && p._gateway ? p._gateway : null; } catch { return null; }
  }
  function toolsService() {
    if (options.toolsService) return options.toolsService;
    try { return options.ctx && typeof options.ctx.get === 'function' ? options.ctx.get('tools') : null; } catch { return null; }
  }

  // ── 生命周期表 ───────────────────────────────────────────────────────────
  const localJobs = new Map(); // taskId → { done, outcome, ac }
  const dshJobs = new Map();  // taskId → { ac, dshTaskId, lastPollAt, pollFailures, rateMicrosPerSecond, estimatedSeconds, progress, submitStartedAt, cleanupTimer }

  function findPaintJob(paint, taskId) {
    try { const list = typeof paint?.listJobs === 'function' ? paint.listJobs(100) : []; return (Array.isArray(list) ? list : []).find((j) => j && j.commandId === taskId) || null; } catch { return null; }
  }

  // ══ 本地 ComfyUI（image + video）══════════════════════════════════════════
  async function healthLocal() {
    const cfg = plainConfig();
    return probePaintHealth({ getConfig: () => cfg, getGateway: gatewayOf, gatewayUrl: cfg.gatewayUrl, now });
  }

  async function localEstimate({ capability, params } = {}) {
    const qty = capability === 'image' ? Math.max(1, Number(params?.n) || 1) : 1;
    return { ok: true, quantity: qty, unit: 'request', estimateMicros: 0 };
  }

  function localExecute(hookCtx) {
    const taskId = String(hookCtx?.taskId || '');
    const capability = String(hookCtx?.capability || '');
    const params = hookCtx?.params || {};
    let mode = 'default';
    let paint = null;
    try { paint = getPaint(); } catch { paint = null; }
    if (!paint || typeof paint.generate !== 'function') return failReturned(capError('CAPABILITY_ADAPTER_DISABLED', '本地画画服务未装配', '重启 DSH 后到画画页查看服务状态', { charged: false }));
    if (!dataHome) return failReturned(capError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '画画适配器装配错误', { charged: false }));
    const config = plainConfig();
    let job;
    try {
      if (capability === 'image') {
        const v = validateLocalImageParams(params, config);
        const images = v.refs.length ? resolveLocalReferences({ inputs: v.refs, dataHome, workspaceRoot }) : [];
        const jobObj = { ac: new AbortController(), done: false, outcome: null, kind: v.kind };
        job = jobObj;
        job.promise = (async () => {
          try {
            const result = await paint.generate({
              kind: v.kind, prompt: params.prompt, model: '', style: params.style || '', size: params.size || '',
              count: v.n, seed: params.seed ?? 0, images, commandId: taskId,
            });
            const modelUsed = String(result?.model || '');
            const refs = persistPaintFiles({ files: result?.files || [], adapterId: PAINT_LOCAL_ADAPTER_ID, model: modelUsed, taskId, dataHome, workspaceRoot, now, kind: 'image' });
            if (!refs.length) throw capPaintError('CAPABILITY_PROVIDER_ERROR', '本地画画完成但没有可登记的产物', '到画画页看成片/任务状态；稍后重试');
            jobObj.outcome = { kind: 'success', result: { media: refs, ...(Number(result?.seed) > 0 ? { seed: Number(result.seed) } : {}) }, usage: null };
          } catch (error) { jobObj.outcome = { kind: 'error', error: mapPaintErrorToCapability(error) }; }
          finally { jobObj.done = true; }
        })();
      } else if (capability === 'video') {
        mode = resolveSubMode(hookCtx, params);
        const v = validateLocalVideoParams(params, config, mode);
        let firstFrame = null;
        if (mode === 'i2v') {
          const refs = resolveLocalReferences({ inputs: [params.firstFrame], dataHome, workspaceRoot });
          firstFrame = refs[0] || null;
        }
        const jobObj = { ac: new AbortController(), done: false, outcome: null, kind: 'video' };
        job = jobObj;
        job.promise = (async () => {
          try {
            const result = await paint.generate({
              kind: 'video', prompt: params.prompt, model: '', mode: mode === 'i2v' ? 'i2v' : '',
              images: firstFrame ? [firstFrame] : [], size: v.size || '',
              ...(v.seconds !== undefined ? { seconds: v.seconds } : {}), commandId: taskId,
            });
            const modelUsed = String(result?.model || '');
            const files = (result?.files || []).map((f) => ({ ...f }));
            const refs = persistPaintFiles({ files, adapterId: PAINT_LOCAL_ADAPTER_ID, model: modelUsed, taskId, dataHome, workspaceRoot, now, kind: 'video' });
            if (!refs.length) throw capPaintError('CAPABILITY_PROVIDER_ERROR', '本地视频生成完成但没有可登记的产物', '到画画页看成片/任务状态；稍后重试');
            const first = files[0] || {};
            const ref = refs[0];
            jobObj.outcome = {
              kind: 'success',
              result: {
                media: refs,
                ...(Number(first.width) > 0 && Number(first.height) > 0 ? { width: Number(first.width), height: Number(first.height) } : {}),
                ...(Number(ref.durationMs) > 0 ? { durationMs: Number(ref.durationMs) } : {}),
                takeId: String(result?.jobId || taskId), shot: '',
              },
              usage: null,
            };
          } catch (error) { jobObj.outcome = { kind: 'error', error: mapPaintErrorToCapability(error) }; }
          finally { jobObj.done = true; }
        })();
      } else {
        return failReturned(capError('CAPABILITY_INVALID_ARGS', `本地画画适配器不支持能力 ${capability}`, '只支持 image / video', { charged: false }));
      }
    } catch (error) {
      return failReturned(mapPaintErrorToCapability(error), { charged: false });
    }
    localJobs.set(taskId, job);
    return {
      status: 'pending', pending: true, taskId, providerTaskId: null, pollAfterMs: 100,
      progress: { stage: 'queued', percent: 2 },
      timeoutMs: Math.min(videoTimeoutMs, capability === 'video' ? 25 * 60 * 1000 : 15 * 60 * 1000),
    };
  }

  async function localPoll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = localJobs.get(taskId);
    if (!job) return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地画画任务状态丢失（宿主可能已重启）；本地免费不涉及金额，重新发起一次即可', hint: '重新发起一次；旧作品文件仍在原作品库' } };
    if (job.done) {
      localJobs.delete(taskId);
      const out = job.outcome;
      if (out && out.kind === 'success') return { status: 'succeeded', result: out.result, providerUsage: null };
      return failReturned(out?.error || capError('CAPABILITY_PROVIDER_ERROR', '本地画画失败'), { charged: false });
    }
    let paint = null; try { paint = getPaint(); } catch {}
    const found = paint ? findPaintJob(paint, taskId) : null;
    const running = found && found.status === 'running';
    let percent;
    if (running && Number(found.progress) > 0) {
      const raw = Number(found.progress);
      percent = Math.max(1, Math.min(99, Math.round(raw <= 1 ? raw * 100 : raw)));
    }
    return {
      status: 'pending', providerTaskId: found?.id || null, pollAfterMs: 120,
      progress: { stage: running ? 'running' : 'queued', ...(percent !== undefined ? { percent } : {}) },
    };
  }

  async function localCancel({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const cancelErr = (code, message, hint = '') => ({ ok: false, error: { __capability: true, code, message: String(message || code).slice(0, 200), hint } });
    const job = localJobs.get(taskId);
    if (!job) return cancelErr('CAPABILITY_TASK_FINISHED', '任务已不在运行');
    if (job.done) { localJobs.delete(taskId); return cancelErr('CAPABILITY_TASK_FINISHED', '任务已经结束，取消不了'); }
    let paint = null; try { paint = getPaint(); } catch {}
    const found = paint ? findPaintJob(paint, taskId) : null;
    if (found && found.status === 'queued') {
      try { paint.cancel(found.id); } catch (error) {
        if (error?.code === 'PAINT_JOB_DONE' || error?.code === 'PAINT_JOB_NOT_FOUND') return cancelErr('CAPABILITY_TASK_FINISHED', '任务已经结束，取消不了');
        if (error?.code === 'PAINT_JOB_RUNNING') return cancelErr('CAPABILITY_NOT_CANCELABLE', '本地画画任务已开始运行，运行中的任务不能中断（等它跑完取结果）', '本地免费不涉及扣费；等它跑完即可，或在画画页标「放弃」');
        return cancelErr('CAPABILITY_NOT_CANCELABLE', String(error?.message || '本地任务取消失败').slice(0, 200));
      }
      localJobs.delete(taskId);
      return { ok: true, charged: false, providerUsage: null };
    }
    if (!found) return cancelErr('CAPABILITY_RATE_LIMITED', '任务还在进入画画队列，稍后再试取消', '等几秒再调用 cancel；若已开始跑就只能等它结束');
    return cancelErr('CAPABILITY_NOT_CANCELABLE', '本地画画任务已开始运行，运行中的任务不能中断（等它跑完取结果）', '本地免费不涉及扣费；等它跑完即可，或在画画页标「放弃」');
  }

  const localSettle = async ({ providerUsage } = {}) => ({
    ok: true, quantity: Math.max(1, Number(providerUsage?.quantity) || 1), unit: 'request', settledMicros: 0, unverified: false,
  });

  // ══ DSH MiniMax H3（video，按秒付费）══════════════════════════════════════
  async function healthDshVideo() {
    let present = false;
    try { present = Boolean(await credentialPresence('MINIMAX_API_KEY')); } catch { present = false; }
    if (!present) return { state: 'unconfigured', reasons: [{ code: 'MINIMAX_CREDENTIAL_MISSING', hint: 'DSH 凭据里没有 MINIMAX_API_KEY；未配置不会调用任何视频生成工具或云端' }] };
    const tools = toolsService();
    if (!tools || typeof tools.execute !== 'function') return { state: 'unconfigured', reasons: [{ code: 'DSH_TOOLS_UNAVAILABLE', hint: '当前 DSH 宿主没有可用的工具注册表（ctx.get("tools").execute）；不会发起任何调用' }] };
    let hasGenerate = true; let hasStatus = true;
    if (typeof tools.get === 'function') {
      try { hasGenerate = Boolean(tools.get('video_generate')); } catch { hasGenerate = false; }
      try { hasStatus = Boolean(tools.get('video_status')); } catch { hasStatus = false; }
    }
    if (!hasGenerate || !hasStatus) return { state: 'unconfigured', reasons: [{ code: 'DSH_VIDEO_TOOL_MISSING', hint: 'DSH 没有注册 video_generate/video_status（dsh-video-forge 未安装或未启用）；不会发起任何调用' }] };
    return { state: 'ready', reasons: [] };
  }

  /** 调一个 DSH 注册工具（只经 ctx.tools.execute 公开边界）；不抛出，返回 {ok,value} 或 {ok:false,message,code,name}。 */
  async function callDshTool(name, args, signal, taskId, suffix) {
    const tools = toolsService();
    if (!tools || typeof tools.execute !== 'function') return { ok: false, thrown: true, code: 'DSH_TOOLS_UNAVAILABLE', name: 'ToolsUnavailable', message: 'DSH 工具注册表不可用' };
    const callId = makeDshCallId(taskId, suffix);
    let batch;
    try {
      batch = await tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], signal });
    } catch (error) {
      return { ok: false, thrown: true, code: 'TOOL_EXECUTE_THREW', name: 'ToolBatchExecutionError', message: sanitizeDshMessage(error?.message || 'DSH 工具调用异常') };
    }
    const r = normalizeDshToolResult(batch, callId);
    if (!r.ok) r.message = sanitizeDshMessage(r.message);
    return r;
  }

  /** 把 MediaInput（mediaRef/path/url）→ DSH video_generate 可接受的参数（绝对本地路径或 https URL）。 */
  function resolveDshMaterial(input, field) {
    if (input === undefined || input === null) return '';
    if (input && input.kind === 'url') return String(input.url);
    if (input && input.kind === 'mediaRef') {
      const r = resolveMediaRef({ id: input.id, dataHome, workspaceRoot, maxBytes: 20 * 1024 * 1024 });
      if (!r.ok) throw capError('CAPABILITY_MEDIA_INVALID', `${field}：${r.error?.message || '媒体引用不合法'}`, r.error?.hint || '换受控引用或本地媒体根内文件');
      if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(String(r.ext || '').toLowerCase())) throw capError('CAPABILITY_MEDIA_INVALID', `${field}：需要图片（收到 ${r.ext || '无扩展名'}）`, '换 png/jpg/webp 参考图');
      return r.absPath;
    }
    if (input && input.kind === 'path') {
      // 用 resolvePaintInput 做同等白名单根校验（不越界/不跟随符号链接到根外）。
      const r = resolvePaintInput({ input, dataHome, workspaceRoot });
      if (!r.ok) throw capError('CAPABILITY_MEDIA_INVALID', `${field}：${r.error?.message || '媒体输入不合法'}`, r.error?.hint || '换受控引用或本地媒体根内文件');
      if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(String(r.ext || '').toLowerCase())) throw capError('CAPABILITY_MEDIA_INVALID', `${field}：需要图片（收到 ${r.ext || '无扩展名'}）`, '换 png/jpg/webp 参考图');
      return r.absPath;
    }
    throw capError('CAPABILITY_MEDIA_INVALID', `${field}：媒体输入不合法`, '用 mediaRef 或 path（受控本地媒体根）');
  }

  function validateDshVideoParams(params = {}, model, mode) {
    const spec = DSH_VIDEO_MODELS[model];
    if (!spec) throw capError('CAPABILITY_ADAPTER_NOT_FOUND', `DSH 视频适配器没有模型 ${model}`, '可选 MiniMax-H3 / MiniMax-H3-Max');
    if (params.generateAudio === true) throw capError('CAPABILITY_INVALID_ARGS', 'MiniMax H3 两个模型都没有音频开关（generateAudio 只能省略或 false）', '省略 generateAudio 或传 false');
    for (const field of ['shot', 'from', 'characters']) {
      if (params[field] !== undefined) throw capError('CAPABILITY_INVALID_ARGS', `DSH 桥接（无会话独立调用）不支持 params.${field}`, '独立调用没有会话工作区/角色登记表；多镜头成片编排请在主人会话内用 DSH 视频能力，或省略该参数');
    }
    if (params.durationSec !== undefined) {
      const d = params.durationSec;
      if (!Number.isInteger(d) || d < spec.durations[0] || d > spec.durations[1]) throw capError('CAPABILITY_INVALID_ARGS', `${model} 时长只支持 ${spec.durations[0]}–${spec.durations[1]} 秒的整数（收到 ${String(d)}）`, '把 durationSec 改到模型允许的整数秒');
    }
    if (params.resolution !== undefined && !normalizeDshResolution(params.resolution, model)) throw capError('CAPABILITY_INVALID_ARGS', `${model} 分辨率只支持 ${spec.resolutions.join(' / ')}（收到 ${String(params.resolution).slice(0, 16)}）`, `resolution 传 ${spec.resolutions.join(' / ')} 或省略`);
    if (params.aspectRatio !== undefined) {
      const ratios = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'];
      if (!ratios.includes(params.aspectRatio)) throw capError('CAPABILITY_INVALID_ARGS', `aspectRatio 只支持 ${ratios.join(' / ')}`, '按官方比例传值或省略');
      if (params.aspectRatio === 'adaptive' && (mode || 't2v') === 't2v') throw capError('CAPABILITY_INVALID_ARGS', '文生视频（t2v）不接受 aspectRatio=adaptive', '传固定比例或省略');
    }
    const has = (v) => v !== undefined && v !== null;
    const refs = Array.isArray(params.referenceImages) ? params.referenceImages : [];
    if (refs.length > 4) throw capError('CAPABILITY_INVALID_ARGS', '参考图最多 4 张（H3 s2v 的桥接上限）', '少放几张参考图');
    if (mode === 't2v') {
      if (has(params.firstFrame) || has(params.lastFrame) || refs.length) throw capError('CAPABILITY_INVALID_ARGS', 'mode=t2v 不接受首帧/尾帧/参考图', '按输入改用 i2v（firstFrame）/flf2v（firstFrame+lastFrame）/s2v（referenceImages）');
    } else if (mode === 'i2v') {
      if (!has(params.firstFrame)) throw capError('CAPABILITY_INVALID_ARGS', 'mode=i2v 需要 params.firstFrame', '给 firstFrame（mediaRef/path/url）或改 mode=t2v');
      if (has(params.lastFrame) || refs.length) throw capError('CAPABILITY_INVALID_ARGS', 'mode=i2v 只接受 firstFrame（不接受 lastFrame/referenceImages）', '按输入改用 flf2v 或 s2v');
    } else if (mode === 'flf2v') {
      if (!has(params.firstFrame) || !has(params.lastFrame)) throw capError('CAPABILITY_INVALID_ARGS', 'mode=flf2v 需要 firstFrame 与 lastFrame', '同时给首帧和尾帧，或改 mode=t2v/i2v');
      if (refs.length) throw capError('CAPABILITY_INVALID_ARGS', 'mode=flf2v 不接受 referenceImages', '按输入改用 s2v');
    } else if (mode === 's2v') {
      if (!refs.length) throw capError('CAPABILITY_INVALID_ARGS', 'mode=s2v 需要 params.referenceImages（至少 1 张主体/风格参考图）', '给 referenceImages，或改 mode=t2v');
      if (has(params.firstFrame) || has(params.lastFrame)) throw capError('CAPABILITY_INVALID_ARGS', 'mode=s2v 不接受 firstFrame/lastFrame', '按输入改用 i2v/flf2v');
    } else {
      throw capError('CAPABILITY_MODE_UNSUPPORTED', `DSH 视频适配器不支持 mode=${String(mode)}`, '可用：t2v/i2v/flf2v/s2v');
    }
  }

  function dshVideoExecute(hookCtx) {
    const taskId = String(hookCtx?.taskId || '');
    const params = hookCtx?.params || {};
    const model = String(hookCtx?.model || '');
    let mode = 't2v';
    let prepared;
    try {
      if (!dataHome) throw capError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '适配器装配错误');
      mode = resolveSubMode(hookCtx, params);
      validateDshVideoParams(params, model, mode);
      // 有效单价：与路由期 checkPriceKnown 用同一纯函数匹配（实际分辨率拼写要规范化后再匹配）。
      const normParams = { ...params, ...(params.resolution !== undefined ? { resolution: normalizeDshResolution(params.resolution, model) } : {}) };
      const rule = matchPricing(hookCtx.manifest?.cost, model, normParams);
      const rate = Number(rule?.unitPriceMicros);
      if (!Number.isSafeInteger(rate) || rate <= 0) throw capError('CAPABILITY_PRICE_UNKNOWN', `DSH 视频 ${model} 没有匹配的有效价目，估值失败`, '请主人核实价目后再用，或换本地画画', { charged: false });
      const refs = Array.isArray(params.referenceImages) ? params.referenceImages.map((x, i) => resolveDshMaterial(x, `referenceImages[${i}]`)) : [];
      const firstFramePath = params.firstFrame !== undefined ? resolveDshMaterial(params.firstFrame, 'firstFrame') : '';
      const lastFramePath = params.lastFrame !== undefined ? resolveDshMaterial(params.lastFrame, 'lastFrame') : '';
      const args = buildDshVideoGenerateArgs({ params: { ...params, ...(params.resolution !== undefined ? { resolution: normalizeDshResolution(params.resolution, model) } : {}) }, model, mode, firstFramePath, lastFramePath, referencePaths: refs });
      const spec = DSH_VIDEO_MODELS[model];
      const estimatedSeconds = Number.isFinite(params.durationSec) ? Number(params.durationSec) : spec.maxEstimateSeconds;
      prepared = { args, rate, estimatedSeconds };
    } catch (error) {
      const e = error && error.__capability === true ? error : capError('CAPABILITY_INVALID_ARGS', String(error?.message || '参数不合法').slice(0, 200), '按参数说明修正后重试');
      return failReturned(e, { charged: false });
    }
    const ac = new AbortController();
    const st = {
      ac, dshTaskId: '', lastPollAt: 0, pollFailures: 0, done: false,
      rateMicrosPerSecond: prepared.rate, estimatedSeconds: prepared.estimatedSeconds,
      progress: { stage: 'submitting', percent: 5 }, submitStartedAt: now(), outcome: null, cleanupTimer: null,
    };
    dshJobs.set(taskId, st);
    st.cleanupTimer = setTimeout(() => {
      if (dshJobs.get(taskId) === st) { try { ac.abort(); } catch {} dshJobs.delete(taskId); }
    }, videoTimeoutMs + 15000);
    st.cleanupTimer.unref?.();
    st.promise = (async () => {
      try {
        const out = await callDshTool('video_generate', prepared.args, ac.signal, taskId, 'gen');
        if (out.ok) {
          const value = out.value && typeof out.value === 'object' ? out.value : {};
          const dshTaskId = String(value.task_id || '');
          if (!dshTaskId) { st.outcome = { kind: 'error', error: capError('CAPABILITY_PROVIDER_ERROR', 'DSH video_generate 没有返回 task_id', '到 DSH 视频面板/状态核对，不要重复提交'), charged: false }; st.done = true; return; }
          st.dshTaskId = dshTaskId;
          st.progress = value.status === 'done' ? { stage: 'running', percent: 90 } : { stage: 'running', percent: 10 };
          return;
        }
        // 提交报错：DSH 侧是否已经建了任务？查只读 video_status（最近 5 条）看有没有本次提交窗口内同模型的新任务。
        let adopted = '';
        let statusReadable = false;
        try {
          const probe = await callDshTool('video_status', { limit: 5 }, ac.signal, taskId, 'st0');
          if (probe.ok) {
            statusReadable = true;
            const list = Array.isArray(probe.value?.tasks) ? probe.value.tasks : [];
            const since = st.submitStartedAt - submitGraceMs;
            const hit = list.find((t) => t && t.provider === 'minimax' && t.model === model && Date.parse(String(t.submitted_at || '')) >= since);
            if (hit && hit.task_id) adopted = String(hit.task_id);
          }
        } catch { /* 忽略：下面保守处理 */ }
        if (adopted) { st.dshTaskId = adopted; st.progress = { stage: 'running', percent: 10 }; return; }
        const preSubmit = statusReadable ? true : classifyDshFailureMessage(out.message, out.code, out.name) === 'pre_submit';
        const hint = preSubmit ? 'DSH 拒绝了本次提交（金额已释放，未扣费）。检查 DSH 视频插件是否启用/模型与参数是否被接受' : '提交结果不确定：DSH 可能已把任务交给供应商并计费；已按预估保守入账，请到账本/DSH 视频面板核对，不要重复提交';
        st.outcome = { kind: 'error', error: capError('CAPABILITY_PROVIDER_ERROR', `DSH 视频提交失败：${out.message || '未知原因'}`, hint, { retryable: false, ...(preSubmit ? { charged: false } : {}) }) };
        st.done = true;
      } catch (error) {
        st.outcome = { kind: 'error', error: capError('CAPABILITY_PROVIDER_ERROR', `DSH 视频桥接异常：${sanitizeDshMessage(error?.message || '未知错误')}`, '稍后先用 status 查任务/账本；不要自动重复提交', { retryable: false }) };
        st.done = true;
      }
    })();
    return {
      status: 'pending', pending: true, taskId, providerTaskId: null, pollAfterMs: 300,
      progress: { stage: 'submitting', percent: 3 },
      timeoutMs: videoTimeoutMs,
    };
  }

  /** 完成：把 DSH 输出的视频文件复制进统一能力产物目录并登记 MediaRef（不删 DSH 原文件）。 */
  function persistDshVideo(row, st, task, model) {
    const fromLocation = extractDshArtifactPath(row?.location);
    if (!fromLocation) throw capError('CAPABILITY_PROVIDER_ERROR', 'DSH 视频已完成但产物位置无法解析（没有拿到本地绝对路径）', '到 DSH 视频面板查看成片位置；账本已按实际用量结算');
    let stat = null; try { stat = fs.statSync(fromLocation); } catch { stat = null; }
    if (!stat || !stat.isFile() || stat.size <= 0) throw capError('CAPABILITY_PROVIDER_ERROR', 'DSH 视频已完成但产物文件不存在/为空', '到 DSH 视频面板查看成片；账本已按实际用量结算');
    const ext = path.extname(fromLocation).toLowerCase() || '.mp4';
    const mime = ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'video/mp4';
    return storeArtifact({
      dataHome, workspaceRoot, srcPath: fromLocation, kind: 'video', mime, ext, provenance: { adapter: DSH_VIDEO_ADAPTER_ID, model, taskId: String(task.taskId || '') },
      prefix: 'paint-video', now: () => (typeof now === 'function' ? now() : Date.now()), source: DSH_VIDEO_ADAPTER_ID, originTaskId: st.dshTaskId || String(row?.task_id || ''),
    });
  }

  function dshUsageOf(row) {
    const bill = row?.billing && typeof row.billing === 'object' ? row.billing : null;
    const outputSeconds = bill && bill.state === 'reported' && Number.isFinite(Number(bill.output_seconds)) && Number(bill.output_seconds) > 0 ? Number(bill.output_seconds) : null;
    return { bill, outputSeconds };
  }

  async function dshVideoPoll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const ms = typeof now === 'function' ? now() : Date.now();
    const st = dshJobs.get(taskId);
    if (!st) {
      return { status: 'failed', error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: 'DSH 视频任务状态丢失（宿主可能已重启）；费用已按预估保留/结算，待主人核实', hint: '用 status 查任务；不要自动重复提交' } };
    }
    if (!st.dshTaskId) {
      if (st.done) {
        const err = st.outcome?.error || capError('CAPABILITY_PROVIDER_ERROR', 'DSH 视频提交失败');
        dshJobs.delete(taskId); clearTimeout(st.cleanupTimer);
        return failReturned(err, { charged: err?.charged === false ? false : undefined });
      }
      return { status: 'pending', providerTaskId: null, pollAfterMs: 300, progress: st.progress };
    }
    // 节流：内核每 tick 都会问一次；真正调用 DSH video_status 的间隔不低于 pollThrottleMs。
    const sinceLast = ms - st.lastPollAt;
    if (st.lastPollAt > 0 && sinceLast < pollThrottleMs) {
      return { status: 'pending', providerTaskId: st.dshTaskId, pollAfterMs: Math.max(15, Math.min(5000, pollThrottleMs - sinceLast)), progress: st.progress };
    }
    st.lastPollAt = ms;
    const out = await callDshTool('video_status', { task_id: st.dshTaskId }, st.ac.signal, taskId, 'st');
    if (!out.ok) {
      st.pollFailures += 1;
      if (st.pollFailures >= 3) {
        dshJobs.delete(taskId); clearTimeout(st.cleanupTimer);
        return { status: 'failed', error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: `DSH 视频状态连续查询失败（${out.message || '未知原因'}）`, hint: '已按预估保守结算/保留，请到账本与 DSH 视频面板核对；不要重复提交' } };
      }
      return { status: 'pending', providerTaskId: st.dshTaskId, pollAfterMs: 500, progress: st.progress };
    }
    st.pollFailures = 0;
    const rows = Array.isArray(out.value?.tasks) ? out.value.tasks : [];
    const row = rows.find((t) => t && t.task_id === st.dshTaskId) || rows[0] || null;
    if (!row) return { status: 'pending', providerTaskId: st.dshTaskId, pollAfterMs: 800, progress: st.progress };
    const status = String(row.status || '').toLowerCase();
    const usage = dshUsageOf(row);
    const rate = st.rateMicrosPerSecond;
    if (status === 'succeeded') {
      dshJobs.delete(taskId); clearTimeout(st.cleanupTimer);
      const usageOut = { unit: 'second', unitPriceMicros: rate, estimatedSeconds: st.estimatedSeconds, ...(usage.outputSeconds !== null ? { outputSeconds: usage.outputSeconds, seconds: usage.outputSeconds, quantity: usage.outputSeconds } : {}) };
      try {
        const ref = persistDshVideo(row, st, task, String(task?.model || row.model || ''));
        return {
          status: 'succeeded',
          result: { media: [ref], ...(usage.outputSeconds !== null ? { durationMs: Math.round(usage.outputSeconds * 1000) } : {}), takeId: st.dshTaskId },
          providerUsage: usageOut,
        };
      } catch (error) {
        const e = error && error.__capability === true ? error : capError('CAPABILITY_PROVIDER_ERROR', 'DSH 视频产物落库失败', '到 DSH 视频面板查看成片；账本已按实际用量结算');
        return { status: 'failed', error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: String(e.message || 'DSH 视频产物落库失败').slice(0, 240), hint: String(e.hint || '到 DSH 视频面板查看成片；账本已按实际用量结算').slice(0, 240) }, providerUsage: usageOut };
      }
    }
    if (status === 'failed' || status === 'cancelled' || status === 'orphaned' || status === 'unconfirmed') {
      dshJobs.delete(taskId); clearTimeout(st.cleanupTimer);
      const raw = sanitizeDshMessage(row.error || (status === 'unconfirmed' ? '提交结果未知（可能已计费）' : 'DSH 视频任务失败'));
      const usageOut = { unit: 'second', unitPriceMicros: rate, estimatedSeconds: st.estimatedSeconds, ...(usage.outputSeconds !== null ? { outputSeconds: usage.outputSeconds, seconds: usage.outputSeconds, quantity: usage.outputSeconds } : {}) };
      // 供应商任务失败/取消：不证明未计费 → 不标 charged:false（内核按预估保守结算 unverified）；确有用量则按用量结。
      return { status: 'failed', error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: `DSH 视频生成未成功（${status}）：${raw || '未知原因'}`, hint: '费用按实际用量或预估保守入账；请到 DSH 视频面板/账本核对，不要自动重复提交' }, providerUsage: usageOut };
    }
    const pct = Number.isFinite(Number(row.progress)) ? Math.max(0, Math.min(99, Math.round(Number(row.progress) * 100))) : undefined;
    st.progress = { stage: status === 'running' ? 'running' : 'queued', ...(pct !== undefined ? { percent: pct } : {}) };
    return { status: 'pending', providerTaskId: st.dshTaskId, pollAfterMs: Math.max(100, pollThrottleMs || 300), progress: st.progress };
  }

  const dshVideoEstimateHook = async ({ model, params, pricingRule } = {}) => dshVideoEstimate({ model, params, pricingRule });
  const dshVideoSettleHook = async ({ task, outcome, providerUsage, estimateMicros } = {}) => dshVideoSettle({ task, outcome, providerUsage, estimateMicros });

  // P80-S5：song（ACE-Step 1.5 / ComfyUI）与画画共用单队列、同一 GPU 租约，挂在这里即随 paintHooks 一起装配。
  const songHooks = createSongHooks({ dataHome, workspaceRoot, getPaint, getConfig, now });

  return {
    [PAINT_LOCAL_ADAPTER_ID]: {
      health: healthLocal, estimate: localEstimate, execute: localExecute, poll: localPoll, cancel: localCancel, settle: localSettle,
    },
    [DSH_VIDEO_ADAPTER_ID]: {
      health: healthDshVideo, estimate: dshVideoEstimateHook, execute: dshVideoExecute, poll: dshVideoPoll, settle: dshVideoSettleHook,
    },
    ...songHooks,
  };
}
