/**
 * @file android overlay-core.js
 * @role P72-S8 悬浮桌宠的**纯逻辑**（无 DOM/无 IndexedDB/无网络；Node 单测直接 import）：
 *       偏好归一化、公开素材清单解析/校验、旧帧包形态与待机/被摸条目选择、本地动作图/旧帧/占位模式规划、轻点反应规划。
 *       DOM/缓存读取/播放由 overlay.js 调 S7 `pet-cache.js`/`pet-asset-loader.js`/`pet-player.js` 完成。
 * @note 清单来自原生落盘的公开 `pet.assets` 视图（无 file/路径/密钥）；缓存键/校验仍走 S7 原逻辑；不写记忆/情绪。
 */
import {
  validatePublicMotionManifest, buildLocalMotionEngine, localTapReaction,
  createPetTempoController, createTempoClock, createTempoEngineBridge, createTempoSeed,
} from './pet-motion.js';
export { createTempoSeed };

export const OVERLAY_SIZES = Object.freeze(['s', 'm', 'l']);
export const OVERLAY_PREFS_DEFAULT = Object.freeze({ size: 'm', reduceMotion: false, autoActivity: true });
export const OVERLAY_PLACEHOLDER_NOTE = '手机里还没缓存 ta 的素材，回 App 的「桌宠」页联网保存一次。';

/** 只保留白名单偏好字段；未知/坏值回默认（保守：reduceMotion 只有 true 才开，autoActivity 只有 false 才关）。 */
export function normalizeOverlayPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    size: OVERLAY_SIZES.includes(String(src.size)) ? String(src.size) : 'm',
    reduceMotion: src.reduceMotion === true,
    autoActivity: src.autoActivity !== false,
  };
}

/**
 * 解析原生落盘的公开清单文本（`{legacy?, motion?}`）。
 * motion 必须过 S7 `validatePublicMotionManifest`；legacy 只接受有 version+entries[]+forms{} 的对象。
 * @returns {{ok:boolean, code:string, legacy:object|null, motion:object|null, motionError:string}}
 */
export function parseOverlayManifest(rawText) {
  const empty = (code) => ({ ok: false, code, legacy: null, motion: null, motionError: '' });
  if (typeof rawText !== 'string' || !rawText.trim()) return empty('PET_OVERLAY_NO_MANIFEST');
  let raw = null;
  try { raw = JSON.parse(rawText); } catch { return empty('PET_OVERLAY_BAD_MANIFEST'); }
  if (!raw || typeof raw !== 'object') return empty('PET_OVERLAY_BAD_MANIFEST');
  let legacy = null;
  let motion = null;
  let motionError = '';
  const leg = raw.legacy;
  if (leg && typeof leg === 'object' && leg.version && Array.isArray(leg.entries) && leg.forms && typeof leg.forms === 'object') {
    legacy = leg;
  }
  if (raw.motion) {
    let checked = null;
    try { checked = validatePublicMotionManifest(raw.motion); } catch { checked = null; }
    if (checked && checked.ok === true && checked.manifest) motion = checked.manifest;
    else motionError = String(checked && checked.error ? checked.error : '动作图清单校验没通过');
  }
  if (!legacy && !motion) return { ok: false, code: 'PET_OVERLAY_NO_VALID_MANIFEST', legacy: null, motion: null, motionError };
  return { ok: true, code: '', legacy, motion, motionError };
}

/** 旧帧包形态选择：优先 pro（当前主形态），再 flash/whale/第一个；无则 ''。 */
export function overlayLegacyForm(legacy) {
  const forms = legacy && legacy.forms && typeof legacy.forms === 'object' ? legacy.forms : {};
  for (const name of ['pro', 'flash', 'whale']) {
    if (forms[name] && typeof forms[name] === 'object') return name;
  }
  return Object.keys(forms)[0] || '';
}

/**
 * 从旧帧包选「待机/被摸」条目（manifest.forms.<form>.actions）：找不到动作时回落 idle/default；
 * 返回 {form, assetId, idleAssetId} 或 null（没有可用条目）。
 */
export function overlayLegacyRequest(legacy, action = 'idle') {
  const form = overlayLegacyForm(legacy);
  const doc = form && legacy.forms[form] ? legacy.forms[form] : null;
  if (!doc) return null;
  const entries = Array.isArray(legacy.entries) ? legacy.entries : [];
  const has = (id) => Boolean(id) && entries.some((entry) => entry && entry.id === id);
  const actions = doc.actions && typeof doc.actions === 'object' ? doc.actions : {};
  const idleId = String(actions.idle || doc.default || '');
  const idleAssetId = has(idleId) ? idleId : '';
  const wanted = action && action !== 'idle' ? String(actions[action] || '') : idleAssetId;
  const assetId = has(wanted) ? wanted : idleAssetId;
  if (!assetId) return null;
  return { form, assetId, idleAssetId: idleAssetId || assetId };
}

/**
 * P72-S8-fix4：旧帧包「被摸 pat」**独立条目**（与 idle 不同且确实存在）才返回；没有独立 pat 素材返回 null。
 * 悬浮层点击时用它决定是否在上层叠加播放一次性 pat；没有则只做本地反馈动画/气泡（不静默、不拿 idle 冒充 pat）。
 */
export function overlayLegacyPat(legacy, preferredForm = '') {
  if (!legacy || !legacy.forms || typeof legacy.forms !== 'object') return null;
  const form = preferredForm && legacy.forms[preferredForm] ? String(preferredForm) : overlayLegacyForm(legacy);
  const doc = form && legacy.forms[form] ? legacy.forms[form] : null;
  if (!doc) return null;
  const actions = doc.actions && typeof doc.actions === 'object' ? doc.actions : {};
  const patId = String(actions.pat || '');
  const idleId = String(actions.idle || doc.default || '');
  if (!patId || patId === idleId) return null;
  const entries = Array.isArray(legacy.entries) ? legacy.entries : [];
  if (!entries.some((entry) => entry && entry.id === patId)) return null;
  return { form, assetId: patId, idleAssetId: idleId };
}

/**
 * 规划悬浮层用哪种本地播放模式（只读缓存）：
 *  1) motion：动作图公开清单校验通过，且 `buildMotion`（默认 S7 buildLocalMotionEngine）能用已缓存条目拼出可用子图；
 *  2) legacy：旧帧包待机条目已缓存 → 旧帧/水鲸本地循环；
 *  3) placeholder：都没有 → 诚实占位（不假装在动）。
 * @param {{manifest:object|string, prefs?:object, hasEntry?:(entry:object)=>boolean, now?:Function, seed?:number,
 *   buildMotion?:Function}} params
 */
export function planOverlayMode(params = {}) {
  const raw = params.manifest;
  let parsed;
  if (typeof raw === 'string') parsed = parseOverlayManifest(raw);
  else if (raw && typeof raw === 'object' && ('legacy' in raw || 'motion' in raw)) {
    if (raw.ok === false) parsed = { ok: false, code: raw.code || 'PET_OVERLAY_NO_MANIFEST', legacy: null, motion: null, motionError: raw.motionError || '' };
    else parsed = { ok: Boolean(raw.legacy || raw.motion), code: '', legacy: raw.legacy || null, motion: raw.motion || null, motionError: raw.motionError || '' };
  } else parsed = parseOverlayManifest('');
  const prefs = normalizeOverlayPrefs(params.prefs);
  const hasEntry = typeof params.hasEntry === 'function' ? params.hasEntry : () => false;
  const buildMotion = typeof params.buildMotion === 'function' ? params.buildMotion : buildLocalMotionEngine;
  if (parsed.motion && typeof buildMotion === 'function') {
    let built = null;
    const tempoClock = createTempoClock(0);
    try {
      built = buildMotion({
        manifest: parsed.motion,
        hasEntry,
        now: () => tempoClock.peek(),
        auto: prefs.autoActivity === true,
        seed: Number.isFinite(Number(params.seed)) ? Number(params.seed) : 20261217,
      });
    } catch { built = null; }
    if (built && built.ok === true && built.engine) {
      // P72-S7-tempo：本地动作图接 S2 动态时长（seed/visit 只在内存；离线无心情数值 → 默认 300/0）。
      let tempo = null;
      let engine = built.engine;
      try {
        tempo = createPetTempoController({
          engine: built.engine,
          graph: built.graph,
          clock: tempoClock,
          seed: params.tempoSeed ? String(params.tempoSeed) : createTempoSeed(),
          visits: params.tempoVisits && typeof params.tempoVisits === 'object' ? params.tempoVisits : { edge: {}, pose: {} },
          getMood: typeof params.getMood === 'function' ? params.getMood : () => null,
          getReducedMotion: typeof params.getReducedMotion === 'function' ? params.getReducedMotion : () => prefs.reduceMotion === true,
          now: typeof params.now === 'function' ? params.now : () => Date.now(),
        });
        engine = createTempoEngineBridge(tempo);
      } catch {
        tempo = null;
        engine = built.engine;
      }
      built.rawEngine = built.engine;
      built.engine = engine;
      built.tempo = tempo;
      built.clock = tempoClock;
      return { kind: 'motion', built, manifest: parsed };
    }
  }
  const legacyReq = parsed.legacy ? overlayLegacyRequest(parsed.legacy, 'idle') : null;
  if (legacyReq && hasEntry({ id: legacyReq.assetId })) return { kind: 'legacy', request: legacyReq, manifest: parsed };
  return {
    kind: 'placeholder',
    reason: parsed.ok ? 'PET_OVERLAY_NO_CACHED' : (parsed.code || 'PET_OVERLAY_NO_MANIFEST'),
    manifest: parsed,
  };
}

/** 当前动作图播放请求里的 state（与 S7 角色页本地态同口径：statusFields + form + graphRev）。 */
export function motionStateFor(plan, graphRev = '') {
  if (!plan || plan.kind !== 'motion' || !plan.built || !plan.built.engine) return null;
  const fields = plan.built.engine.statusFields();
  return { ...fields, form: plan.built.form, graphRev: String(graphRev || '') };
}

/** 轻点规划：动作图 → S7 localTapReaction（本地 route/pat，不联网）；旧帧包 → 被摸条目；否则轻晃。 */
export function tapOverlay({ plan, now, engineOverride } = {}) {
  if (plan && plan.kind === 'motion' && plan.built && plan.built.engine) {
    const engine = engineOverride || plan.built.engine;
    let reaction = null;
    try { reaction = localTapReaction(engine, { now: Number.isFinite(Number(now)) ? Number(now) : undefined, tag: 'overlay-touch' }); } catch { reaction = null; }
    if (reaction && reaction.ok === true) return { kind: 'motion', reaction };
    return { kind: 'nudge', reaction: reaction || { ok: false } };
  }
  if (plan && plan.kind === 'legacy' && plan.manifest && plan.manifest.legacy) {
    const pat = overlayLegacyRequest(plan.manifest.legacy, 'pat');
    if (pat) return { kind: 'legacy-pat', request: pat };
  }
  return { kind: 'nudge' };
}

/** 占位/状态短句（只给悬浮页 badge/回报用，不冒充电脑状态）。 */
export function overlayNoteFor(plan) {
  if (plan && plan.kind === 'motion') return '手机本地：动作图（缓存）';
  if (plan && plan.kind === 'legacy') return '手机本地：旧帧包（缓存）';
  return OVERLAY_PLACEHOLDER_NOTE;
}

// ── P72-S8-fix3：纯 JS SHA-256（不依赖 crypto.subtle / import map / 第三方包）─────────
// 根因：悬浮页是 http://局域网IP 的非安全上下文，WebView 里 crypto.subtle 可能不存在；S7 pet-sync.js 的兜底是
// `import('@noble/hashes/sha2.js')`，主页面靠 index.html 的 import map 能解析，而悬浮本地页没有 import map/vendor，
// verifyPetAsset 抛错 → loader 把每个原生缓存字节都当坏缓存删掉 → player 只能显示「她」占位泡（badge 还显示手机本地）。
// 悬浮页改用本函数做 size+sha256 校验，完全离线/自包含；主页面校验逻辑不动。
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** 纯 JS SHA-256：Uint8Array/ArrayBuffer/视图 → 小写 hex；不是字节视图返回 ''。 */
export function sha256HexBytes(value) {
  const bytes = value instanceof Uint8Array ? value
    : value instanceof ArrayBuffer ? new Uint8Array(value)
      : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null;
  if (!bytes) return '';
  const len = bytes.length;
  const padded = new Uint8Array((((len + 9) + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const bitLen = len * 8;
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
  view.setUint32(padded.length - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667; let h1 = 0xbb67ae85; let h2 = 0x3c6ef372; let h3 = 0xa54ff53a;
  let h4 = 0x510e527f; let h5 = 0x9b05688c; let h6 = 0x1f83d9ab; let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15]; const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0; let b = h1; let c = h2; let d = h3; let e = h4; let f = h5; let g = h6; let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

export default {
  OVERLAY_SIZES,
  OVERLAY_PREFS_DEFAULT,
  OVERLAY_PLACEHOLDER_NOTE,
  normalizeOverlayPrefs,
  parseOverlayManifest,
  overlayLegacyForm,
  overlayLegacyRequest,
  overlayLegacyPat,
  planOverlayMode,
  motionStateFor,
  tapOverlay,
  overlayNoteFor,
  sha256HexBytes,
  createTempoSeed,
};
