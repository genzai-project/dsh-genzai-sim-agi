/**
 * @file src/paint-styles.js
 * @role 画画风格预设（P43-R2）：默认 8 个，页面可编辑；只拼提示词，不碰工作流
 * @exports PAINT_STYLES, paintStyleById, normalizePaintStyleId, applyPaintStyle
 * @note 纯数据/纯函数；默认值只在这里写一份；用户编辑存 data/paint/styles.json（R7 接）。
 *       风格只用于图片/视频；音乐用 tags，不走这里。
 */

export const PAINT_STYLES = Object.freeze([
  Object.freeze({
    id: 'realistic', label: '写实',
    prompt: 'photorealistic, natural lighting, fine detail, realistic materials',
    negative: 'cartoon, illustration, painting',
  }),
  Object.freeze({
    id: 'watercolor', label: '水彩',
    prompt: 'watercolor painting, soft washes, paper texture, gentle edges',
    negative: 'photo, 3d render, sharp digital lines',
  }),
  Object.freeze({
    id: 'cyberpunk', label: '赛博',
    prompt: 'cyberpunk, neon lights, futuristic city, cinematic contrast',
    negative: 'medieval, watercolor, low contrast',
  }),
  Object.freeze({
    id: 'pixel', label: '像素',
    prompt: 'pixel art, 16-bit, limited palette, crisp pixels',
    negative: 'photorealistic, blurry, anti-aliased',
  }),
  Object.freeze({
    id: 'ink', label: '国风',
    prompt: 'Chinese ink painting, ink wash, xuan paper, elegant negative space',
    negative: 'photo, neon, western cartoon',
  }),
  Object.freeze({
    id: 'anime', label: '动漫',
    prompt: 'anime illustration, clean line art, soft cel shading, expressive eyes',
    negative: 'photorealistic, noisy, sketch',
  }),
  Object.freeze({
    id: 'oil', label: '油画',
    prompt: 'oil painting, visible brush strokes, rich texture, classical composition',
    negative: 'flat vector, pixel art, photo',
  }),
  Object.freeze({
    id: 'minimal', label: '极简',
    prompt: 'minimalist composition, clean background, limited colors, generous negative space',
    negative: 'busy, cluttered, ornate',
  }),
]);

const STYLE_IDS = new Set(PAINT_STYLES.map((item) => item.id));

/** 按 id 取预设；未知返回 null。 */
export function paintStyleById(id) {
  const key = String(id ?? '').trim().toLowerCase();
  if (!key) return null;
  return PAINT_STYLES.find((item) => item.id === key) ?? null;
}

/** 只接受已知 id；空/未知回空串（调用方决定是忽略还是报错）。 */
export function normalizePaintStyleId(id) {
  const key = String(id ?? '').trim().toLowerCase();
  return STYLE_IDS.has(key) ? key : '';
}

function joinPrompt(base, extra) {
  const a = String(base ?? '').trim();
  const b = String(extra ?? '').trim();
  if (!a) return b;
  if (!b) return a;
  return `${a}, ${b}`;
}

function joinNegative(base, extra) {
  const a = String(base ?? '').trim();
  const b = String(extra ?? '').trim();
  if (!a) return b;
  if (!b) return a;
  return `${a}, ${b}`;
}

/**
 * 把风格拼进提示词/负面词。未知风格给稳定错误，不静默忽略。
 * @param {string} styleId
 * @param {{prompt?:string, negative?:string}} [input]
 * @returns {{ok:true,style:string,prompt:string,negative:string}
 *   | {ok:false,code:string,error:string,hint:string}}
 */
export function applyPaintStyle(styleId, { prompt = '', negative = '' } = {}) {
  const raw = String(styleId ?? '').trim();
  if (!raw) return { ok: true, style: '', prompt: String(prompt ?? ''), negative: String(negative ?? '') };
  const hit = paintStyleById(raw);
  if (!hit) {
    return {
      ok: false,
      code: 'PAINT_STYLE_UNKNOWN',
      error: `没有这个风格：${raw}`,
      hint: `可用风格：${PAINT_STYLES.map((item) => `${item.id}（${item.label}）`).join('、')}`,
    };
  }
  return {
    ok: true,
    style: hit.id,
    prompt: joinPrompt(prompt, hit.prompt),
    negative: joinNegative(negative, hit.negative),
  };
}
