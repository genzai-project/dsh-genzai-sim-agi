/**
 * @file video/asr-language.mjs
 * @role P54-R11 ASR 多语言：白名单 / 展示名 / provider 支持矩阵 / 引擎码映射；不支持就报错，不静默降级。
 * @exports ASR_LANGUAGES, ASR_LANGUAGE_LABELS, ASR_LANGUAGE_OPTIONS, normalizeLanguage,
 *          languageSupport, languageForProvider
 * @note 纯函数，不读配置/不联网。`auto` 表示让引擎自己判断；引擎码：SenseVoice 用 `auto`，
 *       Qwen/云端用空串（省略 language 参数）。
 */
export const ASR_LANGUAGES = Object.freeze(['auto', 'zh', 'en', 'ja', 'ko', 'yue']);

export const ASR_LANGUAGE_LABELS = Object.freeze({
  auto: '自动判断',
  zh: '中文',
  en: '英文',
  ja: '日文',
  ko: '韩语',
  yue: '粤语',
});

/** 页面下拉选项（顺序与白名单一致）。 */
export const ASR_LANGUAGE_OPTIONS = Object.freeze(
  ASR_LANGUAGES.map((code) => Object.freeze([code, ASR_LANGUAGE_LABELS[code]])),
);

/** provider → 支持的语言集合（SenseVoice/Qwen 全支持；云端 DashScope 只 zh/en + auto）。 */
const SUPPORT = Object.freeze({
  'local-sensevoice': Object.freeze([...ASR_LANGUAGES]),
  'local-qwen': Object.freeze(['auto', 'zh', 'en', 'ja', 'ko', 'yue']),
  'cloud-dashscope': Object.freeze(['auto', 'zh', 'en']),
  'local-stream': Object.freeze(['auto', 'zh']),
});

/** 规范化语言短名；非法给 code/error/hint。空 → auto。 */
export function normalizeLanguage(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return { ok: true, language: 'auto', engineCode: '' };
  if (!ASR_LANGUAGES.includes(key)) {
    return {
      ok: false,
      code: 'ASR_LANGUAGE',
      error: `识别语言只能是 ${ASR_LANGUAGES.join(' / ')}（收到 ${raw}）`,
      hint: 'auto 让引擎自己判断；粤语/韩语要 SenseVoice 或 Qwen',
    };
  }
  return { ok: true, language: key, engineCode: key === 'auto' ? '' : key };
}

/**
 * 某 provider 是否支持该语言。
 * @returns {{ok:true, language:string, engineCode:string, provider:string}
 *          |{ok:false, code:'ASR_LANGUAGE', error:string, hint:string, language:string, provider:string}}
 */
export function languageSupport(provider, raw) {
  const id = String(provider ?? '').trim().toLowerCase();
  const normalized = normalizeLanguage(raw);
  if (!normalized.ok) return { ...normalized, provider: id };
  const language = normalized.language;
  const support = SUPPORT[id] || SUPPORT['local-sensevoice'];
  if (!support.includes(language)) {
    const label = ASR_LANGUAGE_LABELS[language] || language;
    return {
      ok: false,
      code: 'ASR_LANGUAGE',
      error: `${id} 不支持${label}`,
      hint: id === 'cloud-dashscope'
        ? `云端只支持中文/英文；${label}请换 SenseVoice 或 Qwen`
        : `${label}请换 SenseVoice（支持中/英/日/韩/粤）`,
      language,
      provider: id,
    };
  }
  return {
    ok: true,
    language,
    // SenseVoice 的 auto 直接传 auto；Qwen/云端省略语言参数。
    engineCode: language === 'auto' ? (id === 'local-sensevoice' || id === 'local-stream' ? 'auto' : '') : language,
    provider: id,
  };
}

/** provider + 语言 → 引擎参数；不支持时返回 ASR_LANGUAGE（调用方直接失败）。 */
export function languageForProvider(provider, raw) {
  return languageSupport(provider, raw);
}
