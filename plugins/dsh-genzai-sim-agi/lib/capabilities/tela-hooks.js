/**
 * @file lib/capabilities/tela-hooks.js
 * @role P80-S3 Tela H3 视频适配器宿主钩子：health / estimate / execute / poll / cancel / settle。
 * @exports TELA_ADAPTER_IDS, createTelaHooks, mapTelaErrorToCapability, validateTelaVideoParams, resolveTelaSubMode
 * @note 免费本地：estimate/settle 都是 0 元 request；execute 起异步任务（一个自有 tela 进程树），
 *       cancel 直接 abort → 运行器结束该进程树并清临时目录；健康只读（文件 + 缓存 doctor），失败不抛。
 *       参数同时接受 native 名（size/seconds/audio）与统一入口的规范名（resolution/durationSec/generateAudio），
 *       两处冲突时 fail-closed；negative/seed 经 home_capability 目前会被内核 video 参数表挡下（见 REPORT）。
 */
import { resolvePaintInput } from './paint-media.js';
import {
  TELA_ADAPTER_ID, TELA_MODEL_ID, TELA_DEFAULT_TIMEOUT_MS, TELA_ERROR_CODES,
  createTelaVideoEngine, normalizeTelaSize, normalizeTelaSeconds, resolveTelaPaths,
} from './tela-local.js';

export const TELA_ADAPTER_IDS = Object.freeze({ video: TELA_ADAPTER_ID });

const TELA_MODES = Object.freeze(['t2v', 'i2v', 'flf2v']);
const ALLOWED_PARAMS = Object.freeze([
  'prompt', 'negative', 'size', 'resolution', 'seconds', 'durationSec', 'seed',
  'firstFrame', 'lastFrame', 'audio', 'generateAudio', 'mode', 'windowFrames',
]);

function capError(code, message, hint = '', extra = {}) {
  const error = new Error(String(message || code).slice(0, 240));
  error.__capability = true;
  error.code = code;
  if (hint) error.hint = String(hint).slice(0, 240);
  Object.assign(error, extra);
  return error;
}

/** Tela 运行器错误 → 统一能力错误（只带安全字段）。 */
export function mapTelaErrorToCapability(error) {
  if (error && error.__capability === true && String(error.code || '').startsWith('CAPABILITY_')) return error;
  const code = String(error?.code || '');
  const raw = String(error?.message || error || '').slice(0, 200);
  const hint = String(error?.hint || '').slice(0, 200);
  const base = { details: { localCode: code || 'TELA_UNKNOWN' }, charged: false };
  if (code === TELA_ERROR_CODES.NOT_CONFIGURED) {
    return capError('CAPABILITY_NOT_CONFIGURED', raw || 'Tela 未配置（缺 tela.exe 或权重）', hint || '确认 <本机路径> 与 5 个权重齐全；不自动下载、不自动启动 Studio', base);
  }
  if (code === TELA_ERROR_CODES.UNAVAILABLE) {
    return capError('CAPABILITY_UNAVAILABLE', raw || 'Tela 当前不可用', hint || '检查 Tela 能否运行、显存是否被占；不自动杀别的进程', { ...base, retryable: true });
  }
  if (code === TELA_ERROR_CODES.OOM) {
    return capError('CAPABILITY_PROVIDER_ERROR', raw || 'Tela 显存不足', hint || '先关掉 ComfyUI/别的占显存程序（不自动杀）；换小尺寸/短时长再试', { ...base, retryable: true });
  }
  if (code === TELA_ERROR_CODES.TIMEOUT) {
    return capError('CAPABILITY_TIMEOUT', raw || 'Tela 渲染超时', hint || '首跑含权重加载会更慢；可缩短时长/尺寸后重试', { ...base, retryable: true });
  }
  if (code === TELA_ERROR_CODES.BAD_OUTPUT) {
    return capError('CAPABILITY_PROVIDER_ERROR', raw || 'Tela 产物无效（未通过 ffprobe）', hint || '重试一次；持续失败看 Tela 日志与磁盘空间', base);
  }
  if (code === TELA_ERROR_CODES.CANCELLED) {
    return capError('CAPABILITY_CANCELLED', raw || 'Tela 任务已取消', hint || '已结束本次自有进程树；需要时重新发起', base);
  }
  if (code === TELA_ERROR_CODES.INVALID_ARGS) {
    return capError('CAPABILITY_INVALID_ARGS', raw || 'Tela 参数不合法', hint || '按 1–8 秒、32 对齐尺寸、audio=generate/none 修正', base);
  }
  if (code === TELA_ERROR_CODES.MEDIA_INVALID) {
    return capError('CAPABILITY_MEDIA_INVALID', raw || '首帧/尾帧输入不合法', hint || '换受控 mediaRef，或把图片放进收件箱/成片目录内', base);
  }
  return capError('CAPABILITY_PROVIDER_ERROR', `Tela 视频失败${raw ? `（${raw}）` : ''}`, hint || '稍后重试或换 engine=comfyui', base);
}

function failReturned(error) {
  const mapped = mapTelaErrorToCapability(error);
  return {
    status: 'failed',
    charged: false,
    error: {
      __capability: true,
      code: mapped.code,
      message: String(mapped.message || mapped.code).slice(0, 240),
      error: String(mapped.message || mapped.code).slice(0, 240),
      hint: String(mapped.hint || '').slice(0, 240) || undefined,
      retryable: typeof mapped.retryable === 'boolean' ? mapped.retryable : undefined,
      ...(mapped.details && typeof mapped.details === 'object' ? { details: mapped.details } : {}),
    },
  };
}

/**
 * 子模式解析：顶层 mode 缺省时路由器填 't2v'；params.mode 也接受（口径同 paint-hooks）。
 * 两处显式不一致 → CAPABILITY_INVALID_ARGS（不猜）。
 */
export function resolveTelaSubMode(hookCtx, params) {
  const top = String(hookCtx?.mode || 't2v');
  const inner = params && params.mode !== undefined ? String(params.mode) : '';
  if (inner && inner !== top) {
    if (top === 't2v') return inner;
    throw capError('CAPABILITY_INVALID_ARGS', `顶层 mode=${top} 与 params.mode=${inner} 不一致`, '只传一个 mode（推荐顶层 mode；params.mode 也接受）');
  }
  return inner || top;
}

function pickOne(params, nativeKey, canonicalKey) {
  const native = params[nativeKey];
  const canonical = params[canonicalKey];
  if (native !== undefined && canonical !== undefined && String(native) !== String(canonical)) {
    throw capError('CAPABILITY_INVALID_ARGS', `${nativeKey}=${String(native).slice(0, 16)} 与 ${canonicalKey}=${String(canonical).slice(0, 16)} 冲突`, `只传一个（${nativeKey} 或 ${canonicalKey}）`);
  }
  return native !== undefined ? native : canonical;
}

/**
 * 收窄 params（native + 规范名）并校验 mode/帧/尺寸/时长/音频。纯函数，不碰文件。
 * @returns {{mode:string, prompt:string, negative:string, size:string|undefined, seconds:number|undefined,
 *   seed:number|undefined, audio:'generate'|'none', firstFrame:object|undefined, lastFrame:object|undefined, windowFrames:number}}
 */
export function validateTelaVideoParams(params = {}, mode = 't2v') {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw capError('CAPABILITY_INVALID_ARGS', 'params 必须是对象', '按 video 参数说明传 prompt/size/seconds/...');
  }
  const unknown = Object.keys(params).filter((key) => !ALLOWED_PARAMS.includes(key));
  if (unknown.length) {
    throw capError('CAPABILITY_INVALID_ARGS', `Tela 视频不支持参数：${unknown.slice(0, 6).join(' / ')}`, '只接受 prompt/negative/size(resolution)/seconds(durationSec)/seed/firstFrame/lastFrame/audio(generateAudio)/windowFrames');
  }
  const wantMode = String(mode || 't2v');
  if (!TELA_MODES.includes(wantMode)) {
    throw capError('CAPABILITY_MODE_UNSUPPORTED', `Tela H3 不支持视频模式 ${wantMode}`, '只支持 t2v / i2v / flf2v（s2v 未接入）', { details: { supported: [...TELA_MODES] } });
  }
  const prompt = String(params.prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!prompt) throw capError('CAPABILITY_INVALID_ARGS', 'Tela 需要非空的画面提示词', '给 params.prompt 一段画面/动作/镜头描述');
  if (params.negative !== undefined && (typeof params.negative !== 'string' || params.negative.length > 1000)) {
    throw capError('CAPABILITY_INVALID_ARGS', 'negative 必须是不超过 1000 字的字符串', '省略 negative，或写一段负面词');
  }
  let size;
  const rawSize = pickOne(params, 'size', 'resolution');
  if (rawSize !== undefined) size = normalizeTelaSize(rawSize).size;
  let seconds;
  const rawSeconds = pickOne(params, 'seconds', 'durationSec');
  if (rawSeconds !== undefined) seconds = normalizeTelaSeconds(rawSeconds).requestedSeconds;
  let seed;
  if (params.seed !== undefined) {
    const n = Number(params.seed);
    if (!Number.isInteger(n) || n < 0 || n > 2147483647) throw capError('CAPABILITY_INVALID_ARGS', 'seed 必须是 0–2147483647 的整数（0=随机）', '省略 seed 或传正整数');
    seed = n;
  }
  let audio = 'generate';
  const audioValue = (raw, field) => {
    if (typeof raw === 'boolean') return raw ? 'generate' : 'none';
    const value = String(raw).trim().toLowerCase();
    if (value !== 'generate' && value !== 'none') throw capError('CAPABILITY_INVALID_ARGS', `${field} 只能是 generate 或 none（收到 ${value.slice(0, 16)}）`, '要带声音传 generate；只画面传 none');
    return value;
  };
  if (params.audio !== undefined && params.generateAudio !== undefined) {
    const fromNative = audioValue(params.audio, 'audio');
    const fromCanonical = audioValue(params.generateAudio, 'generateAudio');
    if (fromNative !== fromCanonical) {
      throw capError('CAPABILITY_INVALID_ARGS', `audio=${fromNative} 与 generateAudio=${params.generateAudio === true} 冲突`, '只传一个（audio 或 generateAudio）');
    }
    audio = fromNative;
  } else if (params.audio !== undefined) {
    audio = audioValue(params.audio, 'audio');
  } else if (params.generateAudio !== undefined) {
    audio = audioValue(params.generateAudio, 'generateAudio');
  }
  let windowFrames = 0;
  if (params.windowFrames !== undefined) {
    const n = Number(params.windowFrames);
    if (!Number.isInteger(n) || n < 0 || n > 192) throw capError('CAPABILITY_INVALID_ARGS', 'windowFrames 必须是 0–192 的整数', '0=不启用分窗（长片参数，暂未做 UI）');
    windowFrames = n;
  }
  if (wantMode === 't2v' && (params.firstFrame !== undefined || params.lastFrame !== undefined)) {
    throw capError('CAPABILITY_INVALID_ARGS', 'mode=t2v 不能带 firstFrame/lastFrame', '要给首帧用 mode=i2v；首尾帧用 mode=flf2v');
  }
  if (wantMode === 'i2v') {
    if (params.firstFrame === undefined) throw capError('CAPABILITY_INVALID_ARGS', 'mode=i2v 需要 params.firstFrame（首帧图）', '给 params.firstFrame（mediaRef/path）');
    if (params.lastFrame !== undefined) throw capError('CAPABILITY_INVALID_ARGS', 'mode=i2v 不支持 lastFrame', '要首尾帧用 mode=flf2v');
  }
  if (wantMode === 'flf2v') {
    if (params.firstFrame === undefined || params.lastFrame === undefined) {
      throw capError('CAPABILITY_INVALID_ARGS', 'mode=flf2v 需要 firstFrame 与 lastFrame', '两张图都给（mediaRef/path）');
    }
  }
  return {
    mode: wantMode,
    prompt,
    negative: String(params.negative ?? '').trim(),
    size,
    seconds,
    seed,
    audio,
    firstFrame: params.firstFrame,
    lastFrame: params.lastFrame,
    windowFrames,
  };
}

function resolveFrameMedia(input, field, { dataHome, workspaceRoot }) {
  if (input === undefined) return null;
  const resolved = resolvePaintInput({ input, dataHome, workspaceRoot });
  if (!resolved.ok) {
    const error = resolved.error || {};
    throw capError('CAPABILITY_MEDIA_INVALID', `${field}：${String(error.message || '媒体输入不合法').slice(0, 160)}`, String(error.hint || '换受控 mediaRef，或把图片放进收件箱/成片目录内').slice(0, 200), { details: { field } });
  }
  return { path: resolved.absPath, ext: resolved.ext };
}

/**
 * @param {{dataHome?:string,workspaceRoot?:string,env?:object,now?:Function,paths?:object,engine?:object,
 *          run?:Function,spawnImpl?:Function,probeVideo?:Function,killTree?:Function,doctorImpl?:Function,
 *          timeoutMs?:number,healthCacheTtlMs?:number,pollThrottleMs?:number}} options
 */
export function createTelaHooks(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const dataHome = String(options.dataHome || '');
  const workspaceRoot = String(options.workspaceRoot || '');
  const paths = options.paths || resolveTelaPaths({ env });
  const timeoutMs = Math.max(5000, Number(options.timeoutMs) || TELA_DEFAULT_TIMEOUT_MS);
  const pollThrottleMs = Math.max(0, Math.min(60000, Number(options.pollThrottleMs ?? 0) || 0));
  const engine = options.engine || createTelaVideoEngine({
    dataHome, workspaceRoot, env, now, paths, spawnImpl: options.spawnImpl,
    probeVideo: options.probeVideo, killTree: options.killTree, doctorImpl: options.doctorImpl,
    timeoutMs, healthCacheTtlMs: options.healthCacheTtlMs, run: options.run,
  });
  const jobs = new Map();

  function startJob(taskId, fn) {
    const ac = new AbortController();
    const job = { ac, done: false, outcome: null, progress: null };
    job.promise = Promise.resolve()
      .then(() => fn(ac.signal))
      .then(
        (result) => { job.outcome = { kind: 'success', result }; },
        (error) => { job.outcome = { kind: 'error', error }; },
      )
      .finally(() => { job.done = true; });
    jobs.set(taskId, job);
    return job;
  }

  async function health() {
    try {
      const result = await engine.health();
      return { state: result?.state || 'unavailable', reasons: Array.isArray(result?.reasons) ? result.reasons : [] };
    } catch (error) {
      return {
        state: 'unavailable',
        reasons: [{ code: TELA_ERROR_CODES.UNAVAILABLE, hint: `Tela 健康检查失败（已脱敏）：${String(error?.message || error).slice(0, 120)}` }],
      };
    }
  }

  async function estimate() {
    return { ok: true, quantity: 1, unit: 'request', estimateMicros: 0 };
  }

  async function execute(hookCtx = {}) {
    const taskId = String(hookCtx.taskId || '');
    if (!taskId) return failReturned(capError('CAPABILITY_INTERNAL', '缺少 taskId', 'Tela 适配器装配错误', { charged: false }));
    if (!dataHome) return failReturned(capError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', 'Tela 适配器装配错误', { charged: false }));
    const capability = String(hookCtx.capability || '');
    if (capability !== 'video') return failReturned(capError('CAPABILITY_INVALID_ARGS', `Tela 适配器只支持 video（收到 ${capability}）`, '用 capability=video', { charged: false }));
    if (String(hookCtx.model || '') !== TELA_MODEL_ID) {
      return failReturned(capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的 Tela 视频模型', '用 action="list" 查看该适配器声明的模型（tela-h3-fl2va）', { charged: false }));
    }
    let mode;
    let validated;
    let firstFrame = null;
    let lastFrame = null;
    try {
      mode = resolveTelaSubMode(hookCtx, hookCtx.params || {});
      validated = validateTelaVideoParams(hookCtx.params || {}, mode);
      firstFrame = resolveFrameMedia(validated.firstFrame, 'firstFrame', { dataHome, workspaceRoot });
      lastFrame = resolveFrameMedia(validated.lastFrame, 'lastFrame', { dataHome, workspaceRoot });
    } catch (error) {
      return failReturned(error);
    }
    const job = startJob(taskId, (signal) => engine.generate({
      prompt: validated.prompt,
      negative: validated.negative,
      size: validated.size,
      seconds: validated.seconds,
      seed: validated.seed,
      audio: validated.audio,
      firstFrame,
      lastFrame,
      windowFrames: validated.windowFrames,
      commandId: taskId,
      signal,
      timeoutMs,
      onProgress: (progress) => {
        if (!progress) return;
        const percent = Number(progress.percent);
        if (Number.isFinite(percent)) job.progress = { stage: 'running', percent: Math.max(1, Math.min(99, Math.round(percent))) };
        else job.progress = { stage: String(progress.stage || 'running') };
      },
    }));
    return {
      status: 'pending',
      pending: true,
      taskId,
      providerTaskId: taskId,
      pollAfterMs: 500,
      progress: { stage: 'queued', percent: 1 },
      timeoutMs: Math.min(30 * 60 * 1000, timeoutMs + 120000),
    };
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) {
      return failReturned(capError('CAPABILITY_PROVIDER_ERROR', 'Tela 任务状态丢失（宿主可能已重启）', '重新发起一次即可；本地免费不涉及金额'));
    }
    if (!job.done) {
      if (task?.deadlineAt && Number(task.deadlineAt) <= now()) {
        try { job.ac.abort(); } catch {}
        return { status: 'pending', providerTaskId: taskId, pollAfterMs: 200, progress: job.progress || { stage: 'running' } };
      }
      return { status: 'pending', providerTaskId: taskId, pollAfterMs: Math.max(200, pollThrottleMs || 500), ...(job.progress ? { progress: job.progress } : {}) };
    }
    jobs.delete(taskId);
    const outcome = job.outcome;
    if (outcome && outcome.kind === 'success') {
      const result = outcome.result || {};
      const media = result.mediaRef ? [result.mediaRef] : [];
      if (!media.length) return failReturned(capError('CAPABILITY_PROVIDER_ERROR', 'Tela 完成但没有可登记的产物', '看 Tela 日志/磁盘空间；稍后重试'));
      return {
        status: 'succeeded',
        result: {
          media,
          ...(Number(result.durationMs) > 0 ? { durationMs: Number(result.durationMs) } : {}),
          ...(Number(result.width) > 0 && Number(result.height) > 0 ? { width: Number(result.width), height: Number(result.height) } : {}),
          audio: result.audio === true,
          takeId: taskId,
          shot: '',
        },
        providerUsage: null,
        progress: { stage: 'done', percent: 100 },
      };
    }
    return failReturned(outcome?.error || capError('CAPABILITY_PROVIDER_ERROR', 'Tela 视频失败'));
  }

  async function cancel({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { ok: false, error: { __capability: true, code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    try { job.ac.abort(); } catch {}
    jobs.delete(taskId);
    return { ok: true, charged: false, providerUsage: null };
  }

  async function settle() {
    return { ok: true, quantity: 1, unit: 'request', settledMicros: 0, unverified: false };
  }

  return {
    [TELA_ADAPTER_ID]: { health, estimate, execute, poll, cancel, settle, timeoutMs },
  };
}
