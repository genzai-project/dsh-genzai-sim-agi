/**
 * @file lib/capabilities/text-runner.js
 * @role P76-S3 宿主文字调用收口：按 textAssignments 选目标 → 受控文字适配器/额度闸 → 统一结果/错误。
 * @exports createDshTextRunner, TextRunnerError
 * @note 后台任务来源恒为 system：可走本地免费/主人显式分配且允许的路径；绝不自动转付费云。
 *       不落 prompt/输出正文；错误只带统一 code/人话/hint，不透传原始异常/密钥。
 */
import { QWEN4_PROVIDER, QWEN4_MODEL, backgroundTaskKey, resolveAssignment } from './text-dsh.js';

export class TextRunnerError extends Error {
  constructor(code, message, hint = '') {
    super(message || code);
    this.name = 'TextRunnerError';
    this.code = code || 'CAPABILITY_INTERNAL';
    if (hint) this.hint = hint;
  }
}

function fromEnvelope(env) {
  const e = env?.error || {};
  return new TextRunnerError(e.code || 'CAPABILITY_INTERNAL', e.error || '文字能力调用失败', e.hint || '请到文字页查看模型状态');
}

export function createDshTextRunner({ ctx, capabilityService, textSource, pluginLog = () => {}, tokenBudget = null } = {}) {
  if (!capabilityService || !textSource) throw new Error('createDshTextRunner: 缺少 capabilityService/textSource');
  let lastPreferences = null;
  let lastResolved = null;

  async function readPreferences() {
    try {
      const view = await capabilityService.getPreferencesView();
      lastPreferences = view?.preferences || null;
      return lastPreferences || {};
    } catch { return lastPreferences || {}; }
  }

  /**
   * 解析任务目标（不发起模型调用）。返回 {provider,model,reasoningEffort?,source} 或抛 TextRunnerError。
   */
  async function resolveTarget(task = '') {
    const cat = await textSource.readCatalog({ force: false });
    const prefs = await readPreferences();
    const target = resolveAssignment(prefs, { task, catalog: cat });
    if (!target) {
      throw new TextRunnerError(
        'CAPABILITY_NOT_CONFIGURED',
        '没有可用的 DSH 文字模型：DSH 默认模型没有设置，后台文字也没有分配模型',
        '请主人到文字页查看 DSH 模型目录、分配一个可用模型，或到 DSH 模型设置里选默认模型',
      );
    }
    const taskKey = backgroundTaskKey(task);
    const entry = (cat?.models || []).find((m) => m.provider === target.provider && m.id === target.model) || null;
    if (cat?.ok && !entry && (task || target.source !== 'dsh-default')) {
      // 显式分配或本地默认的目标必须在 DSH 当前目录里；不在则如实拒绝，不换到别的模型。
      throw new TextRunnerError(
        'CAPABILITY_NOT_CONFIGURED',
        `分配的文字模型 ${target.provider}/${target.model} 不在 DSH 当前模型目录里`,
        '请主人到文字页重新选择模型；不会自动改用旧 Ollama 或付费云',
      );
    }
    let effort = String(target.reasoningEffort || '').trim();
    if (effort && entry && Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.length) {
      const allowed = entry.reasoningEfforts.map((e) => (typeof e === 'string' ? e : e.id));
      if (!allowed.includes(effort)) effort = '';
    }
    const resolved = {
      provider: target.provider, model: target.model, source: target.source, task: taskKey,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
    lastResolved = resolved;
    return resolved;
  }

  function available() {
    try {
      if (!ctx?.get?.('llm')?.stream) return false;
      const peek = textSource.peek?.() || {};
      return Boolean(peek.catalog?.ok || peek.selection || lastResolved);
    } catch { return false; }
  }

  /** 旧调用者同步展示用（resolveModel）；真实调用仍走 resolveTarget/流式。 */
  function resolveModelSync(task = '') {
    try {
      const prefs = lastPreferences;
      if (prefs) {
        const t = resolveAssignment(prefs, { task, catalog: textSource.peek?.().catalog || null });
        if (t) return { provider: t.provider, model: t.model, ...(t.reasoningEffort ? { reasoningEffort: t.reasoningEffort } : {}) };
      }
      if (lastResolved) return { provider: lastResolved.provider, model: lastResolved.model, ...(lastResolved.reasoningEffort ? { reasoningEffort: lastResolved.reasoningEffort } : {}) };
      const selection = textSource.readSelection?.() || null;
      return selection ? { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) } : null;
    } catch { return null; }
  }

  /**
   * 后台文字调用（system 来源）。返回 {text, usage, provider, model, adapter, taskId, costMicros}。
   * 不捕获/不重试到云：任何失败都抛 TextRunnerError(code/error/hint)，调用者按原策略决定本地模板/报错。
   */
  async function complete({ task = '', system = '', user = '', messages = null, maxTokens = 1024, temperature = 0.2, effort = '', json = false } = {}) {
    const target = await resolveTarget(task);
    const chosenEffort = target.reasoningEffort || String(effort || '').trim();
    const params = {
      ...(Array.isArray(messages) && messages.length
        ? { messages: messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') })) }
        : { prompt: String(user ?? '') }),
      system: String(system || ''),
      maxTokens: Math.max(1, Math.min(200000, Math.round(Number(maxTokens) || 1024))),
      temperature: Math.min(2, Math.max(0, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2)),
      ...(task ? { task: backgroundTaskKey(task) } : {}),
      ...(chosenEffort ? { effort: chosenEffort } : {}),
      ...(json === true ? { json: true } : {}),
    };
    let env;
    try {
      env = await capabilityService.runTextInternal({
        provider: target.provider, model: target.model, params, origin: 'system',
        session: `text-bg:${backgroundTaskKey(task)}`, waitMs: 30000,
      });
    } catch {
      throw new TextRunnerError('CAPABILITY_INTERNAL', '文字能力内核暂时不可用', '请稍后重试；若一直失败请主人看诊断日志');
    }
    if (!env || env.ok !== true) throw fromEnvelope(env);
    const result = env.result || {};
    const usage = result.usage || null;
    if (tokenBudget?.recordExternalUsage && usage) {
      try {
        tokenBudget.recordExternalUsage({
          category: 'other', sessionId: `text:${backgroundTaskKey(task)}`, model: target.model, usage,
          at: Date.now(), label: `文字任务:${backgroundTaskKey(task)}`,
        });
      } catch {}
    }
    return {
      text: String(result.text ?? ''),
      finishReason: result.finishReason || 'stop',
      usage,
      provider: target.provider,
      model: target.model,
      adapter: env.adapter || null,
      taskId: env.taskId || null,
      costMicros: Number(env.usage?.settledCostMicros) || 0,
      origin: 'system',
    };
  }

  /**
   * 只给“必须自己调用 ctx.llm.stream（例如带图片 block）”的本地免费路径：
   * 返回可用目标；付费/云端/未就绪一律返回 ok:false + 人话原因，不让调用者绕过账本或退回付费云。
   */
  async function resolveDirectTarget({ task = 'petChat', requireImage = false } = {}) {
    let target;
    try { target = await resolveTarget(task); } catch (error) {
      return { ok: false, code: error.code || 'CAPABILITY_NOT_CONFIGURED', error: error.message, hint: error.hint || '' };
    }
    const check = await capabilityService.resolveTextTarget({ provider: target.provider, model: target.model, forceHealth: true });
    if (!check.ok) {
      const e = check.error || {};
      return { ok: false, code: e.code || 'CAPABILITY_UNAVAILABLE', error: e.error || '文字模型当前不可用', hint: e.hint || '请到文字页查看原因' };
    }
    if (check.billable) {
      return {
        ok: false, code: 'CAPABILITY_PAID_NOT_ALLOWED',
        error: '桌宠看图/直连流只允许本地免费文字模型；付费云端必须走受控账本通道',
        hint: '请到文字页把对应任务分配到本地 Qwen4，或等受控云端图片能力接入；不会自动调用付费云',
      };
    }
    const cat = await textSource.readCatalog({ force: false });
    const entry = (cat.models || []).find((m) => m.provider === target.provider && m.id === target.model);
    if (requireImage && entry && Array.isArray(entry.inputModalities) && !entry.inputModalities.includes('image')) {
      return {
        ok: false, code: 'PET_VISION_MODEL_NO_IMAGE',
        error: `当前分配的文字模型 ${target.model} 不接受图片输入`,
        hint: '请到文字页把桌宠闲聊分配到支持图片的本地 Qwen4，或让本机 OCR 文字降级处理',
      };
    }
    return {
      ok: true, provider: target.provider, model: target.model, modelName: entry?.name || target.model,
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      billable: false,
    };
  }

  return { complete, resolveTarget, available, resolveModelSync, resolveDirectTarget };
}
