/**
 * @file src/subsystems/model-config.js
 * @role 四子系统独立模型/强度：解析 provider/model、读取子系统配置
 * @exports parseModelSpec, modelSpecText, subsystemModel, resolveSubsystemModel
 * @note 模型用 `provider/model` 或纯 model（provider 回退 DSH 默认）；不读文件。
 *       P76-FIX-S1：DeepSeek 统一走 deepseek-official；旧 `genzai-…/xxx` 分系统路由名读取时自动归一为 `deepseek-official/xxx`（只读兼容），
 *       新默认/新调用不再使用旧名；各子系统仍独立选 Flash/Pro 与 effort，花费按 GENZAI 子系统额度账本分开记。
 */
import { canonicalTextProvider, canonicalProviderModelRef, DEFAULT_TEXT_PROVIDER } from '../capabilities/text-providers.js';

export const MODEL_EFFORTS = Object.freeze(['low', 'high', 'max']);

export function parseModelSpec(value, fallbackProvider = '') {
  const fallback = canonicalTextProvider(fallbackProvider) || String(fallbackProvider ?? '').trim();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const provider = canonicalTextProvider(value.provider) || fallback;
    const model = String(value.model ?? '').trim();
    return { provider, model };
  }
  const raw = canonicalProviderModelRef(String(value ?? '').trim());
  if (!raw) return { provider: fallback, model: '' };
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: canonicalTextProvider(raw.slice(0, slash)) || fallback, model: raw.slice(slash + 1).trim() };
  }
  return { provider: fallback, model: raw };
}

export function modelSpecText(spec) {
  if (!spec?.model) return '';
  return spec.provider ? `${spec.provider}/${spec.model}` : spec.model;
}

export function subsystemModel(config, id) {
  const raw = config?.subsystems?.[id] ?? {};
  const fallbackProvider = canonicalTextProvider(config?.dsh?.provider) || DEFAULT_TEXT_PROVIDER;
  const parsed = parseModelSpec(raw.model, fallbackProvider);
  const effort = MODEL_EFFORTS.includes(String(raw.effort ?? '').trim()) ? String(raw.effort).trim() : '';
  return { provider: parsed.provider, model: parsed.model, effort, configured: Boolean(parsed.model) };
}

/**
 * P14：给 selectModel 用的“一定能拿到 provider/model”的解析。
 * 顺序：子系统显式 model（旧 genzai-* 路由名读取时归一为 deepseek-official）→ dsh.provider/dsh.model → deepseek-official/deepseek-flash。
 * 只给强度、没给模型时，用它补上当前默认模型，避免 `session.selectModel` 报
 * “Select an available model before sending a message”。
 */
export function resolveSubsystemModel(config, id) {
  const model = subsystemModel(config, id);
  if (model.configured && model.model) return { ...model, source: 'config' };
  const fallbackProvider = canonicalTextProvider(config?.dsh?.provider) || DEFAULT_TEXT_PROVIDER;
  const dshSpec = parseModelSpec(config?.dsh?.model, fallbackProvider);
  const provider = dshSpec.provider || fallbackProvider;
  const modelId = dshSpec.model || 'deepseek-flash';
  return {
    provider,
    model: modelId,
    effort: model.effort,
    configured: false,
    source: 'default',
  };
}
