/**
 * @file src/capabilities/text-providers.js
 * @role P76-FIX-S1 文字模型提供方口径（纯函数）：统一 DeepSeek 到 deepseek-official；旧 genzai-* 分系统路由名只在读取/迁移兼容里识别并改写到 deepseek-official。
 * @exports DEFAULT_TEXT_PROVIDER, LEGACY_TEXT_PROVIDER_IDS, LEGACY_TEXT_PROVIDER_ALIASES, OLLAMA_PROVIDER,
 *          isLegacyTextProvider, isHiddenTextProvider, canonicalTextProvider, canonicalModelSpec, canonicalProviderModelRef,
 *          rewriteLegacyAssignments
 * @note 纯数据/纯函数；不读配置、不发请求。旧名只在这里作只读别名表；任何新默认/新写入/新页面列表都不再出现 genzai-* 作为 provider。
 */

/** 统一后的 DeepSeek 提供方（DSH 实时目录为准，不在项目里存模型清单）。 */
export const DEFAULT_TEXT_PROVIDER = 'deepseek-official';
/** 本机 Ollama（DSH 配置的本地免费小模型提供方）。 */
export const OLLAMA_PROVIDER = 'ollama';

/** P12–P76 旧的分系统 DeepSeek 专用路由别名（只读兼容；DSH profile 里旧条目由主人自行清理）。 */
export const LEGACY_TEXT_PROVIDER_IDS = Object.freeze([
  'genzai-main', 'genzai-qq', 'genzai-bili', 'genzai-work', 'genzai-paint', 'genzai-wechat',
]);

/** 旧别名 → 统一提供方。 */
export const LEGACY_TEXT_PROVIDER_ALIASES = Object.freeze(
  Object.fromEntries(LEGACY_TEXT_PROVIDER_IDS.map((id) => [id, DEFAULT_TEXT_PROVIDER])),
);

export function isLegacyTextProvider(providerId) {
  return Object.prototype.hasOwnProperty.call(LEGACY_TEXT_PROVIDER_ALIASES, String(providerId ?? '').trim().toLowerCase());
}

/** 任何 genzai-* 提供方 id 都视为内部旧别名，不进提供方列表/下拉。 */
export function isHiddenTextProvider(providerId) {
  return String(providerId ?? '').trim().toLowerCase().startsWith('genzai-');
}

/** 旧别名（六个别名之一；或其它 genzai-* 内部名）→ deepseek-official；其余原样 trim。 */
export function canonicalTextProvider(providerId) {
  const id = String(providerId ?? '').trim();
  if (!id) return '';
  const lower = id.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LEGACY_TEXT_PROVIDER_ALIASES, lower)) return LEGACY_TEXT_PROVIDER_ALIASES[lower];
  if (lower.startsWith('genzai-')) return DEFAULT_TEXT_PROVIDER;
  return id;
}

/**
 * `provider/model` 或 `{provider,model,...}` → provider 统一后的同形值。
 * 纯模型名（无 `/`）保持纯模型名（由调用方决定回退 provider）。非字符串/空原样返回。
 */
export function canonicalProviderModelRef(value) {
  if (typeof value !== 'string') return value;
  const raw = value.trim();
  if (!raw) return value;
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash >= raw.length - 1) return value;
  const provider = raw.slice(0, slash).trim();
  const model = raw.slice(slash + 1).trim();
  const nextProvider = canonicalTextProvider(provider);
  if (nextProvider === provider) return value;
  return `${nextProvider}/${model}`;
}

/** 对象形态 `{provider, model, reasoningEffort?}` → provider 统一后的新对象（不改入参）。 */
export function canonicalModelSpec(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return canonicalProviderModelRef(value);
  const provider = canonicalTextProvider(value.provider);
  if (provider === value.provider) return value;
  return { ...value, provider };
}

/**
 * 重写 textAssignments（角色槽位 + background 任务）里的旧 provider；保留 'default'/未知槽位原样。
 * 返回 `{ assignments, changed }`；changed=true 时调用方应备份后原子写回。不改入参。
 */
export function rewriteLegacyAssignments(textAssignments) {
  const input = textAssignments && typeof textAssignments === 'object' && !Array.isArray(textAssignments) ? textAssignments : {};
  let changed = false;
  const fix = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const next = canonicalModelSpec(v);
    if (next !== v) changed = true;
    return next;
  };
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'background' && value && typeof value === 'object' && !Array.isArray(value)) {
      const bg = {};
      for (const [task, raw] of Object.entries(value)) bg[task] = fix(raw);
      out.background = bg;
    } else {
      out[key] = fix(value);
    }
  }
  return { assignments: out, changed };
}
