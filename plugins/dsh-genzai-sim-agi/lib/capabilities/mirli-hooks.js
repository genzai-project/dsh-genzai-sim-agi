/**
 * @file lib/capabilities/mirli-hooks.js
 * @role P80-S4 `local.mirli.tts` 适配器宿主钩子：health / estimate / execute / poll / cancel / settle。
 *       走 Mirli HTTP（mirli-voice.js）＋「她的声音」音色档案（voice-profile.js），按需启动交给 mirli-launcher.js。
 * @exports MIRLI_HOOKS_ADAPTER_ID, createMirliHooks
 * @note 免费本地、不出网（只连 127.0.0.1:17494）。契约与 P76 发声 hooks 同形（同一套 job 表/信封），不新造形态。
 *       失败只回 {code,error,hint}：不含本机路径、不含被合成的正文、不回显 Mirli 原始日志。
 *       自动启动不改变健康三态：Mirli 没跑，健康就是 unavailable（不假 ready）；执行期才会尝试按需拉起。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIRLI_ADAPTER_ID, MIRLI_MAX_CHARS, MIRLI_MODEL_KINDS, MIRLI_ERROR_CODES,
  createMirliClient, mapMirliErrorToCapability, pickMirliModel, pickLanguageParam, resolveMirliOptions, sanitizeMirliText,
} from './mirli-voice.js';
import { createMirliLauncher, sanitizeLauncherLog } from './mirli-launcher.js';
import {
  resolveVoiceReference, attachMirliVoice, clearMirliVoice, describeVoiceProfile, readVoiceProfile,
} from './voice-profile.js';
import { storeArtifact, withTempDir } from './audio-media.js';

export const MIRLI_HOOKS_ADAPTER_ID = MIRLI_ADAPTER_ID;

function capError(code, message, hint = '', extra = {}) {
  const error = new Error(sanitizeMirliText(message || code, 220));
  error.__capability = true;
  error.code = code;
  if (hint) error.hint = sanitizeMirliText(hint, 220);
  Object.assign(error, extra);
  return error;
}

function failReturned(error, { defaultCharged = false } = {}) {
  const e = error && error.__capability === true ? error : null;
  const charged = e && e.charged === false ? false : defaultCharged;
  if (e) {
    return {
      status: 'failed', ...(charged === false ? { charged: false } : {}),
      error: {
        __capability: true, code: e.code, message: String(e.message || e.code).slice(0, 240), error: String(e.message || e.code).slice(0, 240),
        hint: String(e.hint || '').slice(0, 240) || undefined,
        retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
        ...(e.details && typeof e.details === 'object' ? { details: e.details } : {}),
      },
    };
  }
  return {
    status: 'failed', ...(charged === false ? { charged: false } : {}),
    error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: 'Mirli 发声适配器失败（脱敏）', hint: '稍后重试，或到发声页看 Mirli 状态' },
  };
}

/** Mirli 客户端错误 → 能力错误（保留 details/retryable）。 */
function mirliCapabilityError(error) {
  const mapped = mapMirliErrorToCapability(error);
  return capError(mapped.code, mapped.error, mapped.hint, {
    ...(error?.details ? { details: error.details } : {}),
    ...(typeof mapped.retryable === 'boolean' ? { retryable: mapped.retryable } : {}),
    charged: false,
  });
}

function stripped(result) {
  if (!result || typeof result !== 'object') return result;
  const { _meta, _usage, ...rest } = result;
  return rest;
}

/**
 * @param {{dataHome:string, workspaceRoot?:string, env?:object, now?:Function, sleep?:Function, fetchImpl?:Function,
 *          client?:object, launcher?:object, resolveCharacterId?:Function|string, lease?:object,
 *          profile?:object, jobTimeoutMs?:number, pollMs?:number, allowAutoStart?:boolean, pluginLog?:Function}} options
 */
export function createMirliHooks(options = {}) {
  const env = options.env || process.env;
  const dataHome = String(options.dataHome || '');
  const workspaceRoot = String(options.workspaceRoot || '');
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const pluginLog = typeof options.pluginLog === 'function' ? options.pluginLog : () => {};
  const resolvedOptions = resolveMirliOptions({ env });
  const jobTimeoutMs = Math.max(5000, Number(options.jobTimeoutMs) || resolvedOptions.timeouts.jobMs);
  const pollMs = Math.max(10, Number(options.pollMs) || resolvedOptions.timeouts.pollMs);
  const allowAutoStart = options.allowAutoStart !== false;

  const client = options.client || createMirliClient({
    baseUrl: resolvedOptions.baseUrl, token: resolvedOptions.token, fetchImpl, now, sleep, pluginLog,
    timeouts: resolvedOptions.timeouts,
  });
  const launcher = options.launcher || createMirliLauncher({
    dataHome, env, now, sleep, pluginLog,
    probeImpl: () => client.health(),
  });
  const profile = options.profile || {
    read: (characterId) => readVoiceProfile({ dataHome, characterId }),
    describe: (reading, opts) => describeVoiceProfile(reading, opts),
    resolve: (characterId) => resolveVoiceReference({ dataHome, characterId }),
    attach: (characterId, voiceId) => attachMirliVoice({ dataHome, characterId, voiceId, now }),
    clear: (characterId) => clearMirliVoice({ dataHome, characterId, now }),
  };
  const resolveCharacterId = typeof options.resolveCharacterId === 'function'
    ? options.resolveCharacterId
    : (() => String(options.resolveCharacterId || ''));
  /** 可选 GPU 租约（由 lib/index.js 注入；没注入就不占租约，风险在 WIRING/REPORT 里写明）。 */
  const lease = options.lease || null;

  const jobs = new Map();
  function startJob(taskId, fn) {
    const ac = new AbortController();
    const job = { ac, done: false, outcome: null, providerJobId: '', billable: false };
    job.promise = Promise.resolve().then(() => fn(ac.signal, job)).then((result) => {
      job.outcome = { kind: 'success', result: stripped(result), usage: result?._usage || null };
    }, (error) => { job.outcome = { kind: 'error', error }; }).finally(() => { job.done = true; });
    jobs.set(taskId, job);
    return job;
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) {
      return {
        status: 'failed', charged: false,
        error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: 'Mirli 说话任务状态丢失（宿主可能已重启）', hint: '重新发起一次即可；免费任务不会计费' },
      };
    }
    if (!job.done) {
      if (task?.deadlineAt && Number(task.deadlineAt) <= now()) {
        try { job.ac.abort(); } catch { /* 已结束 */ }
        return { status: 'pending', providerTaskId: job.providerJobId || taskId, pollAfterMs: 80 };
      }
      return { status: 'pending', providerTaskId: job.providerJobId || taskId, pollAfterMs: 80, progress: { stage: 'running', percent: 50 } };
    }
    jobs.delete(taskId);
    const out = job.outcome;
    if (out.kind === 'success') return { status: 'succeeded', result: out.result, providerUsage: out.usage || null, progress: { stage: 'done', percent: 100 } };
    return failReturned(out.error);
  }

  async function cancelJob({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    try { job.ac.abort(); } catch { /* 已结束 */ }
    // Mirli 的 /api/jobs/{id}/cancel 是真取消；拿不到 id 就只中止本地等待（服务端可能仍在跑）。
    if (job.providerJobId) {
      try { await client.cancel(job.providerJobId); } catch (error) { try { pluginLog(`[mirli-hooks] 取消远端任务失败：${String(error?.code || 'error')}`); } catch { /* 忽略 */ } }
    }
    jobs.delete(taskId);
    return { ok: true, charged: false, providerUsage: null };
  }

  function requireDataHome() {
    if (!dataHome) throw capError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '发声适配器装配错误', { charged: false });
  }

  function characterId() {
    try { return String(resolveCharacterId() || '').trim(); } catch { return ''; }
  }

  /** 参数收窄：只认 manifest 声明的模型/音色/语言；不支持的 fail-closed（不静默忽略）。 */
  function validateParams(params, modelId) {
    const p = params && typeof params === 'object' ? params : {};
    const text = String(p.text ?? '').trim();
    if (!text) throw capError('CAPABILITY_INVALID_ARGS', '要合成的内容是空的', '给 params.text 一段非空文字', { charged: false });
    if (text.length > MIRLI_MAX_CHARS) {
      throw capError('CAPABILITY_INVALID_ARGS', `Mirli 单次最多 ${MIRLI_MAX_CHARS} 字（收到 ${text.length} 字）`, '把文本拆成更短的几句分别合成', { charged: false });
    }
    const meta = MIRLI_MODEL_KINDS[modelId];
    if (!meta) throw capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的 Mirli 说话模型', '用 action="list" 查看该适配器声明的模型', { charged: false });
    const voice = String(p.voice ?? '').trim() || (meta.kind === 'clone' ? 'self' : 'default');
    if (meta.kind === 'default' && voice !== 'default') {
      throw capError('CAPABILITY_INVALID_ARGS', 'VoxCPM2 只提供默认音色，不做参考音频克隆', '要用她的声音请选 mirli-cosyvoice3 并传 voice="self"；或省略 voice', { charged: false });
    }
    if (meta.kind === 'clone' && voice !== 'self') {
      throw capError('CAPABILITY_INVALID_ARGS', 'CosyVoice3 需要参考音频，只接受 voice="self"', '先在发声页「她的声音」上传参考音频，再传 voice="self"', { charged: false });
    }
    if (p.format !== undefined) {
      const fmt = String(p.format ?? '').trim().toLowerCase() || 'wav';
      if (fmt !== 'wav') throw capError('CAPABILITY_INVALID_ARGS', `Mirli 适配器当前只输出 wav（收到 ${fmt}）`, '省略 format 或传 "wav"', { charged: false });
    }
    // 语速没在 Mirli 侧核实过（per-family request option，未真跑），因此不开放；显式传就明确拒绝。
    if (p.speed !== undefined) {
      throw capError('CAPABILITY_INVALID_ARGS', 'Mirli 适配器暂不支持调语速（未核实该模型族是否暴露语速参数）', '省略 speed；需要变速可在下游用音频工具处理', { charged: false });
    }
    let language = String(p.language ?? '').trim().toLowerCase();
    if (language === 'auto') language = '';
    if (language && language !== 'zh' && language !== 'en') {
      throw capError('CAPABILITY_INVALID_ARGS', `language 只支持 zh/en/auto（收到 ${sanitizeMirliText(language, 16)}）`, '省略 language 或传 zh/en/auto', { charged: false });
    }
    return { text, voice, language, modelId };
  }

  /** 执行前按需拉起 Mirli（只影响“这次调用能不能跑”，不改变健康三态）。 */
  async function ensureMirliReady(signal) {
    const h = await client.health({ signal });
    if (h.reachable) return { ok: true, alreadyReady: true };
    if (!allowAutoStart) {
      throw capError('CAPABILITY_UNAVAILABLE', 'Mirli 没在运行（17494 无响应）', '到发声页启动 Mirli，或由主人手动启动后再试', { charged: false, retryable: true });
    }
    const started = await launcher.ensureReady({ trigger: 'auto' });
    if (started && started.ok === true) return { ok: true, alreadyReady: Boolean(started.alreadyReady), started: Boolean(started.started) };
    const code = String(started?.code || 'MIRLI_UNAVAILABLE');
    const message = sanitizeLauncherLog(started?.error || 'Mirli 没在运行，按需启动失败', 180);
    const hint = sanitizeLauncherLog(started?.hint || '可在发声页手动启动 Mirli，或检查本机 Mirli 安装', 180);
    if (code === 'MIRLI_NOT_CONFIGURED' || code === 'MIRLI_LAUNCHER_MISSING') {
      throw capError('CAPABILITY_NOT_CONFIGURED', message, hint, { charged: false, details: { reason: code } });
    }
    throw capError('CAPABILITY_UNAVAILABLE', message, hint, { charged: false, retryable: true, details: { reason: code } });
  }

  /**
   * voice=self：读档案 → 有缓存的 Mirli voice id 就直接用，否则把参考音频导进 Mirli 音色库、
   * 用 `/api/voices`（kind=clone + source_sound_id + reference_text）建一次克隆音色，并把 voice id 写回档案。
   * 真机链路由 lead 2026-12-22 验证（`_work/P80/s4/live/MIRLI-SMOKE.md` §3）；两道硬要求来自实测：
   *   - 参考音频必须是 **WAV**（Mirli 的入库/建声音都走 readWav）；
   *   - `reference_text` 必填（没有它 Mirli 拒绝建 clone）。
   */
  async function resolveSelfVoice({ runtimeModel, signal }) {
    const id = characterId();
    if (!id) throw capError('CAPABILITY_NOT_CONFIGURED', '当前没有角色身份，无法读取“她的声音”档案', '先在控制台设定当前角色；或改用 mirli-voxcpm2 默认音色', { charged: false });
    const ref = profile.resolve(id);
    if (!ref.ok) throw capError('CAPABILITY_NOT_CONFIGURED', ref.error, ref.hint, { charged: false, details: { state: ref.state } });
    if (ref.mirliVoiceId) return { voiceId: ref.mirliVoiceId, reused: true, referenceText: ref.referenceText };
    if (String(ref.format || '').toLowerCase() !== 'wav') {
      throw capError('CAPABILITY_NOT_CONFIGURED', '参考音频是 MP3，而 Mirli 的克隆入库只吃 WAV', '在发声页把参考音频换成/转成 WAV（16k 单声道就够）再上传', { charged: false, details: { format: String(ref.format || '').slice(0, 10) } });
    }
    if (!String(ref.referenceText || '').trim()) {
      throw capError('CAPABILITY_NOT_CONFIGURED', 'CosyVoice3 克隆需要参考音频的转写文本（reference_text 必填）', '到发声页「她的声音」填上这段参考音频里说的那句话，再试', { charged: false });
    }
    let buffer;
    try { buffer = fs.readFileSync(ref.absPath); } catch { throw capError('CAPABILITY_NOT_CONFIGURED', '参考音频文件读不出来', '到发声页「她的声音」重新上传参考音频', { charged: false }); }
    const created = await client.createCloneVoice({
      name: `GENZAI · ${id}`.slice(0, 120),
      modelId: runtimeModel?.id || '',
      referenceText: ref.referenceText,
      buffer,
      signal,
    });
    try { profile.attach(id, created.voiceId); } catch (error) { try { pluginLog(`[mirli-hooks] 记录克隆音色 id 失败：${String(error?.code || 'error')}`); } catch { /* 忽略：下次会再建一个 */ } }
    return { voiceId: created.voiceId, reused: false, referenceText: ref.referenceText };
  }

  async function runSpeakCore(hookCtx, signal, job) {
    requireDataHome();
    const modelId = String(hookCtx.model || '');
    const clean = validateParams(hookCtx.params || {}, modelId);
    await ensureMirliReady(signal);
    const models = await client.models({ signal });
    const runtime = pickMirliModel(models, modelId);
    let voiceId = '';
    let referenceText = '';
    if (clean.voice === 'self') {
      const self = await resolveSelfVoice({ runtimeModel: runtime, signal });
      voiceId = self.voiceId;
      referenceText = self.referenceText;
      if (runtime.requiresVoiceReference !== true && !voiceId) {
        throw capError('CAPABILITY_NOT_CONFIGURED', '该 CosyVoice3 模型需要参考音频，但没拿到可用的克隆音色', '到发声页「她的声音」重新上传参考音频', { charged: false });
      }
    }
    // 语言：只有模型族真的暴露语言参数时才透传（Mirli 把语言放在 per-family request_options 里）。
    let requestOptions = null;
    let languageUsed = clean.language || 'auto';
    if (clean.language) {
      const paramName = pickLanguageParam(runtime);
      if (!paramName) {
        throw capError('CAPABILITY_INVALID_ARGS', `Mirli 的 ${runtime.name || runtime.id} 没暴露语言参数（只有自动识别）`, '省略 language（或传 auto）；不要用猜测的参数名', { charged: false });
      }
      requestOptions = { [paramName]: clean.language };
    }
    let leaseHeld = null;
    try {
      if (lease && typeof lease.acquire === 'function') {
        try {
          leaseHeld = await lease.acquire({ kind: 'voice', owner: MIRLI_ADAPTER_ID, taskId: String(hookCtx.taskId || '') });
        } catch (error) {
          // 注入方约定了“拿不到就抛”：GPU 被别的本地模型占着时不能硬跑（会 OOM），也绝不杀别人的任务。
          throw capError('CAPABILITY_UNAVAILABLE', '显存正被别的本地模型任务占用（GPU 租约）', '等那个任务结束再试；不会抢占、也不会结束正在跑的进程', {
            charged: false, retryable: true, details: { lease: String(error?.code || 'GPU_LEASE_FAILED').slice(0, 40) },
          });
        }
      }
      const spoken = await client.speak({
        modelId: runtime.id, text: clean.text, voiceId, requestOptions, signal,
        jobTimeoutMs, pollMs,
        onProgress: (progress) => { job.providerJobId = String(progress?.id || ''); },
        name: clean.text.slice(0, 40),
      });
      if (job.providerJobId === '') job.providerJobId = spoken.jobId;
      const ref = await withTempDir({ prefix: 'genzai-mirli-', baseDir: os.tmpdir() }, async (tmp) => {
        const out = path.join(tmp, 'speech.wav');
        fs.writeFileSync(out, spoken.buffer);
        return storeArtifact({
          dataHome, workspaceRoot, srcPath: out, kind: 'audio', mime: 'audio/wav', ext: '.wav',
          durationMs: spoken.durationMs,
          provenance: { adapter: MIRLI_ADAPTER_ID, model: modelId, taskId: String(hookCtx.taskId || '') },
          prefix: 'voice', now,
        });
      });
      return {
        media: [ref],
        text: clean.text,
        voice: clean.voice,
        language: languageUsed,
        durationMs: spoken.durationMs,
        format: 'wav',
        _meta: {
          durationMs: spoken.durationMs, sampleRate: spoken.sampleRate, channels: spoken.channels,
          chars: clean.text.length, adapter: MIRLI_ADAPTER_ID, model: modelId,
          runtimeModel: runtime.id, jobId: spoken.jobId,
          ...(clean.voice === 'self' ? { cloned: true, referenceBound: Boolean(referenceText) } : {}),
        },
        _usage: { unit: 'char', quantity: clean.text.length },
      };
    } finally {
      if (lease && leaseHeld && typeof lease.release === 'function') {
        try { await lease.release(leaseHeld); } catch { /* 释放失败不覆盖结果 */ }
      }
    }
  }

  /** 统一入口：Mirli 客户端错误（MIRLI_*）在这里映射成 CAPABILITY_*；已经是能力错误的原样抛出。 */
  async function runSpeak(hookCtx, signal, job) {
    try {
      return await runSpeakCore(hookCtx, signal, job);
    } catch (error) {
      if (error && error.__capability === true && String(error.code || '').startsWith('MIRLI_')) throw mirliCapabilityError(error);
      throw error;
    }
  }

  function baseExecute(hookCtx) {
    const taskId = String(hookCtx?.taskId || '');
    if (!taskId) return failReturned(capError('CAPABILITY_INTERNAL', '缺少 taskId', '发声适配器装配错误', { charged: false }));
    try {
      // 先同步校验参数：非法参数立刻返回 failed（零请求、零任务），不要排队后才失败。
      validateParams(hookCtx.params || {}, String(hookCtx.model || ''));
    } catch (error) {
      return failReturned(error);
    }
    startJob(taskId, (signal, job) => runSpeak(hookCtx, signal, job));
    return {
      status: 'pending', pending: true, taskId, providerTaskId: taskId, pollAfterMs: 80,
      progress: { stage: 'running', percent: 5 },
      timeoutMs: Math.min(28 * 60 * 1000, jobTimeoutMs + 60000),
    };
  }

  async function health() {
    const reachable = await client.health();
    if (reachable.reachable) return { state: 'ready', reasons: [] };
    const scriptMissing = (() => {
      try { return !fs.statSync(resolvedOptions.startScript).isFile(); } catch { return true; }
    })();
    if (scriptMissing) {
      return {
        state: 'unconfigured',
        reasons: [{ code: 'MIRLI_NOT_INSTALLED', hint: '本机没找到 Mirli 的启动脚本（也可用 GENZAI_MIRLI_START_SCRIPT 指定）；适配器不自动下载/安装' }],
      };
    }
    return {
      state: 'unavailable',
      reasons: [{
        code: 'MIRLI_UNREACHABLE',
        hint: 'Mirli 没在运行（127.0.0.1:17494 无响应）；可在发声页按需启动，或手动启动 Mirli 后刷新',
      }],
    };
  }

  const estimate = async ({ params } = {}) => ({ ok: true, quantity: Math.max(1, String(params?.text || '').length), unit: 'char', estimateMicros: 0 });
  const settle = async ({ providerUsage } = {}) => ({
    ok: true,
    quantity: Number(providerUsage?.quantity ?? 0) || 0,
    unit: typeof providerUsage?.unit === 'string' ? providerUsage.unit : 'char',
    settledMicros: 0,
    unverified: false,
  });

  return {
    [MIRLI_ADAPTER_ID]: {
      health, estimate, execute: baseExecute, poll, cancel: cancelJob, settle,
      // 装配方可拿到启动器（例如按主人开关调用 scheduleKeepAlive）；不是 loader 的 7 个钩子之一。
      __launcher: launcher,
      // 供页面/诊断读取（不是 loader 的 7 个钩子之一，不会被当成钩子用）。
      __diagnostics: () => ({ launcher: launcher.status(), profile: characterId() ? profile.describe(profile.read(characterId()), { includeReferenceText: false }) : null }),
    },
  };
}

export const MIRLI_HOOKS_INTERNALS = Object.freeze({ MIRLI_ERROR_CODES, MIRLI_MODEL_KINDS });
