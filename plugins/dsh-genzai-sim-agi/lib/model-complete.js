/**
 * @file lib/model-complete.js
 * @role 共用的一次性模型调用（角色卡生成/旧卡提取/记忆标题/人格拆分）
 * @exports createModelComplete
 * @depends P76-S3 生产走 textRunner（DSH 真源/文字分配/受控文字能力）；无 textRunner 的旧测试夹具保留旧 DSH/localText 路径
 * @note 生产不再默认走本地 Ollama broker、不再本地失败后自动改走云端；来源为 system，付费云必须主人显式分配且过账本/授权。
 *       失败必须抛带 code 的 Error；不记录原文/密钥。
 * @ai 改这个文件前：① 不要吞掉 finish=error/aborted；② maxTokens 由调用方控制；
 *     ③ 不要在日志里写 prompt/输出全文；④ 本地失败只在 fallbackToCloud 时改走云端。
 */
export function createModelComplete({ ctx, log = () => {}, tokenBudget = null, label = 'model-complete', localText = null, textRunner = null } = {}) {
  // 本地模型上下文一般按 8K 准备；超长输入（例如整张旧人格卡）直接走云端，
  // 避免 Ollama 静默截断后还在本地硬跑一次 JSON。
  const LOCAL_MAX_INPUT = 12000;
  function resolveModel() {
    if (textRunner?.resolveModelSync) {
      try { const hit = textRunner.resolveModelSync('characterCard'); if (hit?.provider && hit?.model) return hit; } catch {}
    }
    try {
      const service = ctx?.get?.('agentDefaultModel');
      const selection = service?.currentSelection?.() ?? null;
      const provider = String(selection?.provider || '').trim();
      const model = String(selection?.model || '').trim();
      return provider && model ? { provider, model } : null;
    } catch {
      return null;
    }
  }

  function localConfig() {
    try { return localText?.publicConfig?.() ?? null; } catch { return null; }
  }

  function resolveLocal(task) {
    if (!task || !localText?.resolveForTask) return null;
    try {
      const hit = localText.resolveForTask(task);
      if (!hit?.model) return null;
      return hit;
    } catch { return null; }
  }

  function available() {
    if (textRunner) {
      try { return Boolean(textRunner.available('characterCard')); } catch { return false; }
    }
    try {
      const cloud = Boolean(ctx?.get?.('llm')?.stream) && Boolean(resolveModel());
      const local = localConfig();
      return Boolean(cloud || (local?.enabled && local?.defaultModel));
    } catch { return false; }
  }

  async function complete({ system, user, maxTokens = 3000, temperature = 0.2, task = '' } = {}) {
    if (textRunner) {
      try {
        const result = await textRunner.complete({ task: task || '', system: String(system || ''), user: String(user || ''), maxTokens, temperature });
        return result.text;
      } catch (error) {
        const mapped = new Error(String(error?.message || '文字模型调用失败').slice(0, 240));
        mapped.code = error?.code || 'MODEL_UNAVAILABLE';
        if (error?.hint) mapped.hint = String(error.hint).slice(0, 240);
        throw mapped;
      }
    }
    const userText = String(user || '');
    const localTarget = resolveLocal(task);
    if (localTarget) {
      if (userText.length > LOCAL_MAX_INPUT) {
        log(`[${label}] 内容 ${userText.length} 字超过本地输入上限，改走云端`);
      } else {
        const config = localConfig();
        const fallback = config?.fallbackToCloud !== false;
        try {
          const result = await localText.complete({
            source: 'task',
            task,
            system: String(system || ''),
            text: userText,
            maxTokens,
            temperature,
            model: localTarget.model,
          });
          return result.text;
        } catch (error) {
          if (!fallback) throw error;
          log(`[${label}] 本地模型失败（${error?.code || 'unknown'}），改走云端：${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
    } else if (task) {
      try {
        const hit = localText?.resolveForTask?.(task);
        if (hit?.reason === 'missing') log(`[${label}] 本地任务配置的模型未安装，改走云端`);
      } catch {}
    }

    const llm = ctx?.get?.('llm');
    if (!llm?.stream) {
      const error = new Error('DSH 模型服务不可用');
      error.code = 'MODEL_UNAVAILABLE';
      throw error;
    }
    const target = resolveModel();
    if (!target) {
      const error = new Error('读不到 DSH 默认模型');
      error.code = 'MODEL_NO_MODEL';
      throw error;
    }
    if (tokenBudget?.block) {
      try {
        const gate = await tokenBudget.block('other');
        if (gate?.blocked) {
          const error = new Error(gate.message || '今日模型额度已到上限');
          error.code = 'MODEL_BUDGET';
          error.hint = '到「用量与额度」调高其他/总额度，或等明天再试';
          throw error;
        }
      } catch (error) {
        if (error?.code === 'MODEL_BUDGET') throw error;
        log(`[${label}] 预算检查失败（继续调用）：${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    const base = {
      provider: target.provider,
      model: target.model,
      system: String(system || ''),
      messages: [{ role: 'user', content: [{ type: 'text', text: String(user || '') }] }],
      maxTokens,
      temperature,
    };
    let text = '';
    let usage = null;
    for (const effort of [undefined, 'low']) {
      try {
        const stream = llm.stream(effort ? { ...base, reasoningEffort: effort } : base);
        for await (const chunk of stream) {
          if (!chunk) continue;
          if (chunk.type === 'text-delta' && chunk.text) text += chunk.text;
          else if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage;
          else if (chunk.type === 'finish') {
            const kind = chunk.reason?.kind;
            if (kind === 'error' || kind === 'aborted') {
              throw new Error(chunk.reason?.failure?.message || (kind === 'aborted' ? '模型调用被取消' : '模型调用失败'));
            }
          }
        }
        if (text.trim()) break;
      } catch (error) {
        if (text.trim()) throw error;
        log(`[${label}] 失败（effort=${effort || '默认'}）：${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    if (!text.trim()) {
      const error = new Error('模型没有返回内容');
      error.code = 'MODEL_EMPTY';
      throw error;
    }
    if (tokenBudget?.recordExternalUsage && usage) {
      try {
        tokenBudget.recordExternalUsage({
          category: 'other', sessionId: label, model: target.model, usage,
          at: Date.now(), label,
        });
      } catch {}
    }
    return text;
  }

  return { complete, available, resolveModel };
}
