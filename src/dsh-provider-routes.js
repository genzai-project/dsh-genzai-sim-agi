/**
 * @file src/dsh-provider-routes.js
 * @role P76-FIX-S1：DSH 分系统文字提供方口径 —— DeepSeek 统一走 deepseek-official；旧 genzai-* 分系统路由块只保留「只读识别」。
 * @exports SUBSYSTEM_ROUTE_IDS, SUBSYSTEM_LABELS, SUBSYSTEM_KEY_REFS, credentialRefFor, providerIdFor, ROUTE_MARK_BEGIN, ROUTE_MARK_END,
 *          localModelDisplayName, normalizeLocalModels, localProviderFromModels, inspectRouteBlock, hasRouteBlock, routeModelIds
 * @note 不再生成/写入/移除 genzai-* 提供方路由（DSH profile 里的旧条目由主人自行清理）。
 *       `providerIdFor` 现在返回统一提供方 deepseek-official；`GENZAI_*_KEY` 引用名只用于只读查询/清理旧凭据。
 *       纯逻辑（无 IO），只解析文本，不写盘。
 */
import { load as loadYaml } from 'js-yaml';
import { SUBSYSTEM_IDS, SUBSYSTEM_LABELS as CATALOG_LABELS } from './subsystems/catalog.js';
import { DEFAULT_TEXT_PROVIDER, canonicalTextProvider } from './capabilities/text-providers.js';

export const SUBSYSTEM_ROUTE_IDS = SUBSYSTEM_IDS;

/** 本机 Ollama 作为 DSH 的本地免费文字 provider（模型以 DSH 实时目录为准）。 */
export const LOCAL_PROVIDER_ID = 'ollama';
export const LOCAL_PROVIDER_LABEL = '本地 Ollama';
export const LOCAL_BASE_URL = 'http://127.0.0.1:11434/v1';
export const LOCAL_PLACEHOLDER_AUTH = 'Bearer ollama';
export const LOCAL_CONTEXT_WINDOW = 8192;
export const LOCAL_MAX_TOKENS = 2048;

export const SUBSYSTEM_LABELS = CATALOG_LABELS;

/** 旧分系统 key 的凭据引用名（只读查询/清理旧凭据用；不再用于新路由/新调用）。 */
export const SUBSYSTEM_KEY_REFS = Object.freeze({
  main: 'GENZAI_MAIN_KEY',
  qq: 'GENZAI_QQ_KEY',
  wechat: 'GENZAI_WECHAT_KEY',
  bili: 'GENZAI_BILI_KEY',
  work: 'GENZAI_WORK_KEY',
  paint: 'GENZAI_PAINT_KEY',
});

export const ROUTE_ENTRY_ID = 'llm-pi-ai';
export const ROUTE_PLUGIN_NAME = '@deepseek-ai/dsh-llm-pi-ai';

/** 旧分系统路由标记（只读识别旧 profile 是否还留有该块）。 */
export const ROUTE_MARK_BEGIN = '# === genzai subsystem routes BEGIN ===';
export const ROUTE_MARK_END = '# === genzai subsystem routes END ===';

export function credentialRefFor(system) {
  return SUBSYSTEM_KEY_REFS[String(system ?? '').toLowerCase()] ?? '';
}

/** 子系统 → 统一文字提供方；未知子系统返回空串。旧 genzai-* 路由名不再返回。 */
export function providerIdFor(system) {
  const id = String(system ?? '').toLowerCase();
  if (!SUBSYSTEM_ROUTE_IDS.includes(id)) return '';
  return canonicalTextProvider(DEFAULT_TEXT_PROVIDER);
}

const ROUTE_MODELS = Object.freeze([
  { id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 1048576, maxTokens: 256000, input: ['text', 'image'] },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1048576, maxTokens: 256000, input: ['text'] },
]);

/** 统一 DeepSeek 提供方下可用的模型 id（给子系统/旧路由开关校验模型名；实际目录仍以 DSH 为准）。 */
export function routeModelIds() {
  return ROUTE_MODELS.map((model) => model.id);
}

const LOCAL_KNOWN_NAMES = Object.freeze({
  'qwen2.5:7b-instruct': 'Qwen2.5 7B Instruct（本地）',
  'deepseek-r1:8b': 'DeepSeek R1 8B（本地）',
  'deepseek-r1:1.5b': 'DeepSeek R1 1.5B（本地）',
});

/** 模型 id → 选择器显示名；未知 id 兜底成「id（本地）」。 */
export function localModelDisplayName(id) {
  const key = String(id ?? '').trim();
  if (!key) return '';
  return LOCAL_KNOWN_NAMES[key] ?? `${key}（本地）`;
}

/** 把 `/api/tags`、`--models-json` 或手填的模型统一成 `{id,name}`。去重、保序。 */
export function normalizeLocalModels(models = []) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(models) ? models : []) {
    const rawId = typeof item === 'string' ? item : (item?.id ?? item?.model ?? item?.name ?? '');
    const id = String(rawId ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const explicitName = typeof item === 'object' && item ? String(item.name ?? '').trim() : '';
    out.push({ id, name: explicitName && explicitName !== id ? explicitName : localModelDisplayName(id) });
  }
  return out;
}

/** 生成 DSH 的 ollama provider 形状；没有模型返回 null。（纯形状，不写 profile） */
export function localProviderFromModels(models = [], { baseUrl = LOCAL_BASE_URL } = {}) {
  const list = normalizeLocalModels(models);
  if (!list.length) return null;
  return {
    displayName: LOCAL_PROVIDER_LABEL,
    api: 'openai-completions',
    baseURL: String(baseUrl || LOCAL_BASE_URL).replace(/\/+$/, ''),
    headers: { Authorization: LOCAL_PLACEHOLDER_AUTH },
    models: list.map((model) => ({
      id: model.id, name: model.name, contextWindow: LOCAL_CONTEXT_WINDOW, maxTokens: LOCAL_MAX_TOKENS,
      input: ['text'], reasoningEfforts: false,
    })),
  };
}

export function hasRouteBlock(text) {
  const source = String(text ?? '');
  return source.includes(ROUTE_MARK_BEGIN) && source.includes(ROUTE_MARK_END);
}

/**
 * 只读：读出 patch 里 llm-pi-ai 条目的 provider 名与本地 Ollama 模型；顺带标记是否还残留旧 genzai-* 分系统路由（legacyProviderIds）。
 * 解析失败时返回空结构，不抛（页面状态降级用）。
 */
export function inspectRouteBlock(text) {
  const source = String(text ?? '');
  const out = { hasBlock: hasRouteBlock(source), providers: {}, providerIds: [], legacyProviderIds: [], localModels: [], error: '' };
  try {
    const parsed = loadYaml(source);
    if (!Array.isArray(parsed)) return out;
    for (const entry of parsed) {
      if (entry?.id !== ROUTE_ENTRY_ID) continue;
      if (entry?.config?.providers && typeof entry.config.providers === 'object') {
        out.providers = { ...out.providers, ...entry.config.providers };
      }
    }
    out.providerIds = Object.keys(out.providers);
    out.legacyProviderIds = out.providerIds.filter((id) => /^genzai-/.test(id));
    const local = out.providers?.[LOCAL_PROVIDER_ID];
    out.localModels = normalizeLocalModels(Array.isArray(local?.models) ? local.models : []);
  } catch (error) {
    out.error = String(error?.message ?? error);
  }
  return out;
}
