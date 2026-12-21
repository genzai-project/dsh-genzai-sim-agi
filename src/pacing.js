/**
 * @file src/pacing.js
 * @role P74-S5 R15 跨端统一发送节奏（纯函数，无计时器/无 I/O；随机源与时钟由调用方注入）。
 * @exports PACING_DEFAULTS, normalizePacingConfig, countEffectiveChars, computeBubbleDelay, planBubbleDelays
 *
 * 口径（P74 已拍板）：
 *  - 第一条气泡前有短暂阅读/思考停顿（默认 firstDelayMs=800ms）。
 *  - 之后每条气泡的延迟 ≈ clamp(gapBaseMs + 前一条有效字数 × 每字耗时 + 抖动, gapMinMs, gapMaxMs)；
 *    每字耗时在 [perCharMinMs, perCharMaxMs]（默认 80–150ms/字）之间随机；抖动在 [jitterMinMs, jitterMaxMs] 之间随机。
 *  - 前一条是图片/表情/语音（媒体）→ 固定短停顿 mediaDelayMs。
 *  - 「有效字数」= 去掉空白后的 Unicode 码点数（Array.from；中英文/emoji 都按 1 个码点算）。
 *  - 本模块只算「该等多久」，不负责睡、不改变发送安全校验/限频/幂等/失败语义；调用方在延迟结束后仍须过自己的发送闸门。
 *  - 配置在 cfg.socialV2.send.pacing（QQ/微信/手机共用同一形状）；enabled=false 时调用方退回各自旧间隔逻辑。
 */
export const PACING_DEFAULTS = Object.freeze({
  enabled: true,
  firstDelayMs: 800,
  gapBaseMs: 800,
  perCharMinMs: 80,
  perCharMaxMs: 150,
  jitterMinMs: 0,
  jitterMaxMs: 0,
  gapMinMs: 1200,
  gapMaxMs: 15000,
  mediaDelayMs: 600,
});

const LIMITS = Object.freeze({
  firstDelayMs: [0, 5000], gapBaseMs: [0, 10000], perCharMinMs: [0, 1000], perCharMaxMs: [0, 1000],
  jitterMinMs: [0, 5000], jitterMaxMs: [0, 5000], gapMinMs: [0, 60000], gapMaxMs: [0, 120000], mediaDelayMs: [0, 10000],
});

function toInt(value, fallback, [min, max]) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function rand01(random) {
  let r = 0.5;
  try { r = Number(random()); } catch { r = 0.5; }
  if (!Number.isFinite(r)) r = 0.5;
  return Math.min(1, Math.max(0, r));
}

/** 配置归一：未知/非法值回退默认；perCharMax < perCharMin 时取相等；gapMax < gapMin 时取相等。 */
export function normalizePacingConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { enabled: src.enabled !== false };
  for (const key of Object.keys(LIMITS)) out[key] = toInt(src[key], PACING_DEFAULTS[key], LIMITS[key]);
  if (out.perCharMaxMs < out.perCharMinMs) out.perCharMaxMs = out.perCharMinMs;
  if (out.gapMaxMs < out.gapMinMs) out.gapMaxMs = out.gapMinMs;
  if (out.jitterMaxMs < out.jitterMinMs) out.jitterMaxMs = out.jitterMinMs;
  return out;
}

/** 有效字数：去掉空白（含全角空格/换行）后的 Unicode 码点数。 */
export function countEffectiveChars(text) {
  return Array.from(String(text ?? '').replace(/\s+/gu, '')).length;
}

/**
 * 计算「发下一条气泡前」要等的毫秒数。
 * @param {{kind?: string, text?: string, bubbles?: string[]}} prev 前一条气泡（kind: text|image|sticker|voice|emoji）
 * @param {object} [rawCfg] pacing 配置（部分字段即可）
 * @param {() => number} [random] 返回 [0,1) 的随机源（测试注入固定序列）
 */
export function computeBubbleDelay(prev, rawCfg, random = Math.random) {
  const cfg = normalizePacingConfig(rawCfg);
  const kind = String(prev?.kind || 'text').toLowerCase();
  if (kind !== 'text') return cfg.mediaDelayMs;
  const chars = countEffectiveChars(prev?.text ?? '');
  const r1 = rand01(random);
  const r2 = rand01(random);
  const perChar = cfg.perCharMinMs + (cfg.perCharMaxMs - cfg.perCharMinMs) * r1;
  const jitter = cfg.jitterMinMs + (cfg.jitterMaxMs - cfg.jitterMinMs) * r2;
  const delay = cfg.gapBaseMs + chars * perChar + jitter;
  return Math.max(cfg.gapMinMs, Math.min(cfg.gapMaxMs, Math.round(delay)));
}

/**
 * 给一串气泡（文本或 {kind,text} 对象）生成「每条气泡之前」的延迟数组（长度 = 条目数）。
 *   delays[0] = 第一条之前的阅读/思考停顿（firstDelayMs）
 *   delays[i>0] = 第 i 条之前的延迟，按第 i-1 条的内容算（见 computeBubbleDelay）
 * 发送方按 delays 逐条等待；第一条之前也可不等（由调用方决定），本函数只给建议值。
 */
export function planBubbleDelays(items, rawCfg, random = Math.random) {
  const cfg = normalizePacingConfig(rawCfg);
  const list = Array.isArray(items) ? items : [];
  const delays = [];
  for (let i = 0; i < list.length; i += 1) {
    if (i === 0) { delays.push(cfg.firstDelayMs); continue; }
    const prev = typeof list[i - 1] === 'string' ? { kind: 'text', text: list[i - 1] } : (list[i - 1] || {});
    delays.push(computeBubbleDelay(prev, cfg, random));
  }
  return delays;
}
