#!/usr/bin/env node
/**
 * build-mobile-pet-assets.mjs —— P71-S10 R41：从现有桌宠运行期素材生成**手机端桌宠素材包**。
 *
 * 来源（只读，不改）：`<数据根>/pet/packs/genzai-v4`（手机精选 12 条 WebM + preview.png）、
 *   `<数据根>/pet/whale/{whale.png,whale-blink.png,whale.json}`。
 *   P72-S9：旧 `packs/flash` / `skins/flash` 已归档；仅当这些旧源仍存在于自定义/夹具数据根时才额外生成旧 `flash` 帧形态（兼容字段），
 *   真实运行数据不再有旧 flash 帧；新 flash 手机素材由 `build-mobile-motion-assets.mjs` 独立产出到 `<pet-assets>/motion/`（flash-next 动作图）。
 * 产出（默认写入运行期，不进 git）：`<数据根>/mobile/pet-assets/manifest.json` + `<form>/*`。
 *   manifest 带 pack 版本（entries 内容派生）、每项 id/form/mime/bytes/sha256/loop/标签、
 *   形态/大小/动作·表情映射、许可与来源（相对数据根，无绝对路径）。
 *
 * 为什么手机端用 WebM 帧包而不是 Live2D：moc3/贴图/Cubism Core 体积大、Core 有单独许可且不入库；
 *   手机端用现有已烘好的透明 WebM（pro/flash）+ 小鲸鱼双帧 PNG，是「同一个她」的轻量近似。
 *   手机按需下载（先 idle/默认条目，其余用到再取），不一次拉完 ~12MB。
 *
 * 用法：
 *   node scripts/build-mobile-pet-assets.mjs                # 生成到 <数据根>/mobile/pet-assets
 *   node scripts/build-mobile-pet-assets.mjs --check        # 只校验现有包（不写盘；不一致退出 1）
 *   node scripts/build-mobile-pet-assets.mjs --data-home <数据根> --out <输出目录>
 *   node scripts/build-mobile-pet-assets.mjs --json         # 机器可读摘要
 * 不进 git 的运行期产物；原始素材只读。已有旧文件不会被删除（manifest 只引用当前条目）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDataHome } from '../src/data-home.js';
import expressionCatalog from '../plugins/dsh-genzai-sim-agi/pet-app/src/expression-catalog.js';
import {
  PET_ASSET_SCHEMA,
  PET_ASSET_PACK_ID,
  PET_ASSET_MIN_CLIENT_VERSION,
  PET_ASSET_MIN_PROTOCOL,
  PET_ASSET_MAX_FILE_BYTES,
  PET_ASSET_MAX_TOTAL_BYTES,
  PET_ASSET_MAX_MANIFEST_BYTES,
  PET_ASSET_MIME_BY_EXT,
  petAssetSha256,
  petAssetVersionOf,
  validatePetAssetManifest,
} from '../src/mobile/pet-assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 手机端 pro 形态精选的帧动作（与 genzai-v4 包/皮肤同源；不含 Live2D 专属 fly）。 */
export const PRO_PHONE_ACTIONS = Object.freeze([
  'idle', 'talk', 'pat', 'sleep', 'celebrate', 'scared',
  'expr-smile', 'expr-sleepy', 'expr-shocked', 'expr-blush', 'expr-angry', 'expr-thinking',
]);
/** 旧 8 语义里没有专属帧的近似（不假装是真表情）。 */
const EXPRESSION_FALLBACK = Object.freeze({
  normal: '',
  closed: 'sleepy',
  open: 'shocked',
  sweat: 'sleepy',
  question: 'thinking',
  dots: 'thinking',
});
const FORM_LABELS = Object.freeze({
  pro: 'pro（少女版）',
  flash: 'flash（Q版）',
  whale: '小鲸鱼',
});
const DEFAULT_LICENSES = Object.freeze({
  pro: { name: '原创素材·项目自有', commercialUse: false, attribution: 'GENZAI 主人原创立绘（genzai-v4）' },
  flash: { name: '原创素材·项目自有', commercialUse: false, attribution: 'GENZAI 主人原创 Q 版（B226；flash 帧包）' },
  whale: { name: '原创素材·项目自有', commercialUse: true, attribution: 'GENZAI 主人原创水彩小鲸鱼（C880）' },
});

function readJson(file, what) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new Error(`读不到${what}`); }
  try { return JSON.parse(raw); } catch { throw new Error(`${what}不是合法 JSON`); }
}

function jsonIfExists(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function fileIfExists(file) {
  try { const stat = fs.statSync(file); return stat.isFile() ? stat : null; } catch { return null; }
}

function cleanLicense(raw, fallback) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const name = typeof src.name === 'string' && src.name ? src.name.slice(0, 200) : fallback.name;
  const attribution = typeof src.attribution === 'string' && src.attribution ? src.attribution.slice(0, 400) : fallback.attribution;
  return { name, commercialUse: typeof src.commercialUse === 'boolean' ? src.commercialUse === true : fallback.commercialUse === true, attribution };
}

function safeSourceLabel(rel) {
  // 只写相对数据根的源位置（绝不写绝对路径）。
  return String(rel).replace(/\\/g, '/').slice(0, 120);
}

/**
 * 解析手机端可用动作/表情映射。
 * @param {string} form
 * @param {object} pack 源帧包 manifest（actions/expressions）
 * @param {object|null} skin 源皮肤 skin.json（actions 语义→frame）
 * @param {Set<string>} directActionIds 实际纳入包里的非表情帧动作 id
 * @param {Set<string>} includedIds 实际纳入包里的全部帧动作 id（含 expr-*）
 * @param {string} defaultId 默认条目 id
 */
function buildActionMaps(form, pack, skin, directActionIds, includedIds, defaultId) {
  const actions = {};
  for (const actionId of directActionIds) actions[actionId] = `${form}-${actionId}`;
  const skinActions = skin && typeof skin.actions === 'object' && skin.actions ? skin.actions : {};
  for (const [semantic, value] of Object.entries(skinActions)) {
    const frame = value && typeof value === 'object' ? String(value.frame ?? '') : '';
    if (!frame || !directActionIds.has(frame)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(semantic)) continue;
    actions[semantic] = `${form}-${frame}`;
  }
  const packExpr = pack && typeof pack.expressions === 'object' && pack.expressions ? pack.expressions : {};
  const direct = (action) => (includedIds.has(action) ? `${form}-${action}` : '');
  const resolveBasic = (name) => {
    const wanted = String(name ?? '');
    if (!wanted) return '';
    const hitDirect = direct(`expr-${wanted}`);
    if (hitDirect) return hitDirect;
    const mapped = typeof packExpr[wanted] === 'string' ? packExpr[wanted] : '';
    if (mapped) {
      const hitMapped = direct(mapped);
      if (hitMapped) return hitMapped;
    }
    const fb = EXPRESSION_FALLBACK[wanted];
    if (fb) {
      const hitFallback = direct(`expr-${fb}`);
      if (hitFallback) return hitFallback;
    }
    return '';
  };
  const expressions = {};
  const expressionFx = {};
  for (const semantic of expressionCatalog.ALL_EXPRESSIONS) {
    let asset = '';
    if (expressionCatalog.isExaggerated(semantic)) {
      expressionFx[semantic] = expressionCatalog.fxFor(semantic);
      asset = resolveBasic(expressionCatalog.flashBaseFor(semantic));
    } else {
      asset = resolveBasic(semantic);
    }
    expressions[semantic] = asset || defaultId;
  }
  return { actions, expressions, expressionFx };
}

function sizeOfPack(pack) {
  const crop = pack && typeof pack.crop === 'object' && pack.crop ? pack.crop : {};
  const ground = pack && typeof pack.ground === 'object' && pack.ground ? pack.ground : {};
  const windowSize = ground.windowSize && typeof ground.windowSize === 'object' ? ground.windowSize : {};
  const source = pack && typeof pack.source === 'object' && pack.source ? pack.source : {};
  const pick = (value, fallback = 0) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  return {
    width: pick(crop.w),
    height: pick(crop.h),
    fps: pick(source.fps, 24),
    frames: pick(source.frames),
    windowWidth: pick(windowSize.width, 300),
    windowHeight: pick(windowSize.height, 340),
    modelHeight: pick(ground.modelHeight),
    feetOffset: pick(ground.feetOffset),
  };
}

/**
 * 生成素材包计划（读源文件、算 sha/大小、组 manifest；不写盘）。
 * @param {{dataHome:string}} input
 * @returns {{ok:true, manifest:object, payloads:Array<{file:string,data:Buffer}>, summary:object}|{ok:false, code:string, error:string}}
 */
export function planPetAssetPack({ dataHome = '' } = {}) {
  const data = path.resolve(String(dataHome ?? '').trim());
  if (!data) return { ok: false, code: 'PET_ASSET_SOURCE', error: '缺少数据根（--data-home）' };
  const entries = [];
  const payloads = [];
  const idSet = new Set();
  const addPayload = (entry, sourceRel, sourceFile) => {
    if (idSet.has(entry.id)) throw new Error(`条目 id 重复：${entry.id}`);
    let stat;
    try { stat = fs.statSync(sourceFile); } catch { throw new Error(`缺少源素材：${sourceRel}`); }
    if (!stat.isFile()) throw new Error(`源素材不是文件：${sourceRel}`);
    const dataBytes = fs.readFileSync(sourceFile);
    if (!dataBytes.length) throw new Error(`源素材是空文件：${sourceRel}`);
    if (dataBytes.length > PET_ASSET_MAX_FILE_BYTES) throw new Error(`源素材超过单文件上限：${sourceRel}`);
    const sha256 = petAssetSha256(dataBytes);
    const ext = String(entry.file).split('/').pop().split('.').pop().toLowerCase();
    const mime = entry.mime || PET_ASSET_MIME_BY_EXT[ext] || '';
    if (!mime) throw new Error(`无法识别素材类型：${sourceRel}`);
    entries.push({
      ...entry,
      mime,
      bytes: dataBytes.length,
      sha256,
      source: safeSourceLabel(sourceRel),
    });
    payloads.push({ file: entry.file, data: dataBytes });
    idSet.add(entry.id);
  };

  const licenses = {};
  const forms = {};

  // ── flash（可选兼容）：仅当旧 packs/flash + skins/flash 仍存在时才构建（真实数据已归档，不再需要旧 flash 帧）──
  const legacyFlashDir = path.join(data, 'pet', 'packs', 'flash');
  const legacyFlashSkin = path.join(data, 'pet', 'skins', 'flash', 'skin.json');
  if (fs.existsSync(path.join(legacyFlashDir, 'manifest.json')) && fs.existsSync(legacyFlashSkin)) {
    const dir = path.join(data, 'pet', 'packs', 'flash');
    const pack = readJson(path.join(dir, 'manifest.json'), 'flash 帧包 manifest');
    const skin = jsonIfExists(path.join(data, 'pet', 'skins', 'flash', 'skin.json'));
    licenses.flash = cleanLicense(skin?.license ?? pack.license, DEFAULT_LICENSES.flash);
    const actions = Array.isArray(pack.actions) ? pack.actions : [];
    const actionIds = new Set();
    const includedIds = new Set();
    for (const action of actions) {
      const actionId = String(action?.id ?? '');
      const fileName = path.basename(String(action?.file ?? ''));
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(actionId) || !fileName || fileName !== String(action?.file ?? '')) {
        throw new Error(`flash 帧包动作 id/文件不合法：${actionId || '（空）'}`);
      }
      const isExpr = /^expr-/.test(actionId);
      addPayload({
        id: `flash-${actionId}`,
        form: 'flash',
        kind: 'video',
        action: actionId,
        file: `flash/${fileName}`,
        loop: action.loop !== false,
        oneShot: action.oneShot === true,
        label: String(action.label ?? actionId).slice(0, 40),
      }, `pet/packs/flash/${fileName}`, path.join(dir, fileName));
      includedIds.add(actionId);
      if (!isExpr) actionIds.add(actionId);
    }
    if (!actionIds.has('idle')) throw new Error('flash 帧包缺少 idle 动作');
    const previewFile = path.join(data, 'pet', 'skins', 'flash', 'preview.png');
    if (fileIfExists(previewFile)) {
      addPayload({
        id: 'flash-preview', form: 'flash', kind: 'image', role: 'preview', file: 'flash/preview.png', label: '预览图',
      }, 'pet/skins/flash/preview.png', previewFile);
    }
    const maps = buildActionMaps('flash', pack, skin, actionIds, includedIds, 'flash-idle');
    forms.flash = {
      label: FORM_LABELS.flash,
      render: 'frames',
      note: '手机用已烘好的透明 WebM 帧包（与桌宠 flash 同源）；表情夸张款 = 基础表情 + 特效名',
      default: 'flash-idle',
      ...(fileIfExists(previewFile) ? { preview: 'flash-preview' } : {}),
      size: sizeOfPack(pack),
      actions: maps.actions,
      expressions: maps.expressions,
      expressionFx: maps.expressionFx,
    };
  }

  // ── pro：手机精选帧（Idle/Talk/Pat/Sleep/Celebrate/Scared + 6 表情）+ preview ──
  {
    const dir = path.join(data, 'pet', 'packs', 'genzai-v4');
    const pack = readJson(path.join(dir, 'manifest.json'), 'genzai-v4 帧包 manifest');
    const skin = jsonIfExists(path.join(data, 'pet', 'skins', 'genzai-v4', 'skin.json'));
    licenses.pro = cleanLicense(skin?.license ?? pack.license, DEFAULT_LICENSES.pro);
    const byId = new Map((Array.isArray(pack.actions) ? pack.actions : []).map((action) => [String(action?.id ?? ''), action]));
    if (!byId.has('idle')) throw new Error('genzai-v4 帧包缺少 idle 动作');
    const actionIds = new Set();
    const includedIds = new Set();
    for (const actionId of PRO_PHONE_ACTIONS) {
      const action = byId.get(actionId);
      if (!action) continue;
      const fileName = path.basename(String(action.file ?? ''));
      if (!fileName || fileName !== String(action.file ?? '')) throw new Error(`genzai-v4 动作文件不合法：${actionId}`);
      addPayload({
        id: `pro-${actionId}`,
        form: 'pro',
        kind: 'video',
        action: actionId,
        file: `pro/${fileName}`,
        loop: action.loop !== false,
        oneShot: action.oneShot === true,
        label: String(action.label ?? actionId).slice(0, 40),
      }, `pet/packs/genzai-v4/${fileName}`, path.join(dir, fileName));
      includedIds.add(actionId);
      if (!/^expr-/.test(actionId)) actionIds.add(actionId);
    }
    const previewFile = path.join(data, 'pet', 'skins', 'genzai-v4', 'preview.png');
    if (fileIfExists(previewFile)) {
      addPayload({
        id: 'pro-preview', form: 'pro', kind: 'image', role: 'preview', file: 'pro/preview.png', label: '预览图',
      }, 'pet/skins/genzai-v4/preview.png', previewFile);
    }
    const maps = buildActionMaps('pro', pack, skin, actionIds, includedIds, 'pro-idle');
    forms.pro = {
      label: FORM_LABELS.pro,
      render: 'frames',
      note: '手机用 pro 的已烘帧包（WebM 近似表现），不含 Live2D 模型/贴图/Cubism Core；8 个夸张表情 = 基础表情帧 + 特效名',
      default: 'pro-idle',
      ...(fileIfExists(previewFile) ? { preview: 'pro-preview' } : {}),
      size: sizeOfPack(pack),
      actions: maps.actions,
      expressions: maps.expressions,
      expressionFx: maps.expressionFx,
    };
  }

  // ── whale：双帧 PNG + 动画参数（呼吸/摆尾/眨眼）──────────────────────────
  {
    const dir = path.join(data, 'pet', 'whale');
    const meta = readJson(path.join(dir, 'whale.json'), '小鲸鱼参数');
    // P72-S9：旧 skins/genzai-whale 已归档；水彩鲸许可来自项目自有默认（data/pet/whale 源与包内来源记录）。
    licenses.whale = cleanLicense(null, DEFAULT_LICENSES.whale);
    addPayload({
      id: 'whale-base', form: 'whale', kind: 'image', role: 'sprite', file: 'whale/whale.png', label: '小鲸鱼',
    }, 'pet/whale/whale.png', path.join(dir, 'whale.png'));
    addPayload({
      id: 'whale-blink', form: 'whale', kind: 'image', role: 'blink', file: 'whale/whale-blink.png', label: '眨眼帧',
    }, 'pet/whale/whale-blink.png', path.join(dir, 'whale-blink.png'));
    addPayload({
      id: 'whale-meta', form: 'whale', kind: 'json', role: 'meta', file: 'whale/whale.json', label: '鲸鱼动画参数',
    }, 'pet/whale/whale.json', path.join(dir, 'whale.json'));
    const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    const size = meta && typeof meta.size === 'object' && meta.size ? meta.size : {};
    const width = num(size.width, 0);
    const height = num(size.height, 0);
    if (!(width > 0 && height > 0)) throw new Error('小鲸鱼参数缺少 size.width/height');
    forms.whale = {
      label: FORM_LABELS.whale,
      render: 'sprites',
      note: '双帧 PNG；呼吸/摆尾/眨眼按 anim 参数程序化（不依赖视频解码）',
      default: 'whale-base',
      preview: 'whale-base',
      blink: 'whale-blink',
      meta: 'whale-meta',
      size: { width, height },
      anim: {
        tail: {
          rootX: num(meta?.tail?.rootX, 0.72),
          ampPx: num(meta?.tail?.ampPx, 3.0),
          ms: num(meta?.tail?.ms, 2600),
        },
        breath: {
          ms: num(meta?.breath?.ms, 3200),
          scaleX: num(meta?.breath?.scaleX, 0.004),
          scaleY: num(meta?.breath?.scaleY, 0.018),
        },
        strips: num(meta?.strips, 28),
        blink: {
          durationMs: num(meta?.blinkTiming?.durationMs, 120),
          minGapMs: num(meta?.blinkTiming?.minGapMs, 4000),
          maxGapMs: num(meta?.blinkTiming?.maxGapMs, 6000),
        },
      },
      actions: { idle: 'whale-base' },
      expressions: {},
    };
  }

  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > PET_ASSET_MAX_TOTAL_BYTES) {
    return { ok: false, code: 'PET_ASSET_BUDGET', error: `素材包总体积 ${totalBytes} 超过预算 ${PET_ASSET_MAX_TOTAL_BYTES}` };
  }
  const version = petAssetVersionOf(entries);
  const manifest = {
    schema: PET_ASSET_SCHEMA,
    id: PET_ASSET_PACK_ID,
    version,
    generatedAt: new Date().toISOString(),
    minClientVersion: PET_ASSET_MIN_CLIENT_VERSION,
    protocol: PET_ASSET_MIN_PROTOCOL,
    licenses,
    forms,
    entries,
  };
  const validated = validatePetAssetManifest(manifest);
  if (!validated.ok) return { ok: false, code: 'PET_ASSET_INVALID', error: validated.error };
  const summary = {
    ok: true,
    id: manifest.id,
    version,
    count: entries.length,
    totalBytes,
    forms: Object.keys(forms),
    manifests: {
      flash: (forms.flash?.actions ? Object.keys(forms.flash.actions).length : 0),
      pro: (forms.pro?.actions ? Object.keys(forms.pro.actions).length : 0),
    },
  };
  return { ok: true, manifest, payloads, summary };
}

function fileDigest(file) {
  try {
    const data = fs.readFileSync(file);
    return { bytes: data.length, sha256: petAssetSha256(data) };
  } catch {
    return null;
  }
}

/** 把计划写到目标目录（只写目标目录内；先写文件后写 manifest，manifest 原子替换；不删旧文件）。 */
export function writePetAssetPack({ out = '', plan } = {}) {
  if (!plan?.ok) return plan ?? { ok: false, code: 'PET_ASSET_SOURCE', error: '没有可写的计划' };
  const target = path.resolve(String(out ?? '').trim());
  if (!target) return { ok: false, code: 'PET_ASSET_OUT', error: '缺少输出目录' };
  let written = 0;
  let kept = 0;
  for (const payload of plan.payloads) {
    const dest = path.resolve(target, ...String(payload.file).split('/'));
    const base = target.endsWith(path.sep) ? target : `${target}${path.sep}`;
    if (!dest.startsWith(base)) return { ok: false, code: 'PET_ASSET_OUT', error: '输出路径越界' };
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const existing = fileIfExists(dest);
    if (existing && existing.size === payload.data.length) {
      try {
        if (petAssetSha256(fs.readFileSync(dest)) === petAssetSha256(payload.data)) { kept += 1; continue; }
      } catch {}
    }
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, payload.data);
      fs.renameSync(tmp, dest);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    written += 1;
  }
  const manifestText = `${JSON.stringify(plan.manifest, null, 2)}\n`;
  if (Buffer.byteLength(manifestText, 'utf8') > PET_ASSET_MAX_MANIFEST_BYTES) {
    return { ok: false, code: 'PET_ASSET_BUDGET', error: 'manifest 超过体积上限' };
  }
  const manifestFile = path.join(target, 'manifest.json');
  const tmp = `${manifestFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, manifestText, { encoding: 'utf8' });
    fs.renameSync(tmp, manifestFile);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
  return { ok: true, out: target, written, kept, version: plan.manifest.version };
}

/** 只读校验现有包（不写盘）：manifest 结构/版本 + 每个文件 size/sha256 与计划一致。 */
export function checkPetAssetPack({ out = '', plan } = {}) {
  if (!plan?.ok) return plan ?? { ok: false, code: 'PET_ASSET_SOURCE', error: '没有可校验的计划' };
  const target = path.resolve(String(out ?? '').trim());
  if (!target) return { ok: false, code: 'PET_ASSET_OUT', error: '缺少包目录' };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8')); } catch {
    return { ok: false, code: 'PET_ASSETS_MISSING', error: 'manifest.json 不存在或不是合法 JSON' };
  }
  const validated = validatePetAssetManifest(raw);
  if (!validated.ok) return { ok: false, code: 'PET_ASSETS_CORRUPT', error: validated.error };
  if (raw.version !== plan.manifest.version) {
    return { ok: false, code: 'PET_ASSETS_STALE', error: '现有素材包版本与素材源不一致，需要重建' };
  }
  const expected = new Map(plan.payloads.map((payload) => [payload.file, payload]));
  const have = new Set();
  for (const entry of raw.entries) {
    const payload = expected.get(entry.file);
    if (!payload) return { ok: false, code: 'PET_ASSETS_STALE', error: `多出/过期条目：${entry.id}` };
    have.add(entry.file);
    let digest;
    try { digest = fileDigest(path.resolve(target, ...String(entry.file).split('/'))); } catch { digest = null; }
    if (!digest) return { ok: false, code: 'PET_ASSETS_MISSING', error: `缺文件：${entry.id}` };
    if (digest.bytes !== entry.bytes || digest.sha256 !== entry.sha256) {
      return { ok: false, code: 'PET_ASSETS_CORRUPT', error: `文件与 manifest 不一致：${entry.id}` };
    }
  }
  for (const payload of plan.payloads) {
    if (!have.has(payload.file)) return { ok: false, code: 'PET_ASSETS_STALE', error: '现有包缺少条目' };
  }
  return { ok: true, out: target, version: raw.version, count: raw.entries.length, totalBytes: raw.entries.reduce((sum, entry) => sum + entry.bytes, 0) };
}

function parseArgs(argv) {
  const args = { dataHome: '', out: '', check: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') args.check = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--data-home') { args.dataHome = String(argv[i + 1] ?? ''); i += 1; }
    else if (arg === '--out') { args.out = String(argv[i + 1] ?? ''); i += 1; }
    else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

const HELP = `用法：node scripts/build-mobile-pet-assets.mjs [--data-home <dir>] [--out <dir>] [--check] [--json]
  默认数据根来自 src/data-home.js；默认输出 <数据根>/mobile/pet-assets。
  --check 只校验现有包（不写盘）；不一致退出 1。`;

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { console.error(`❌ ${error.message}`); process.exit(1); }
  if (args.help) { console.log(HELP); return; }
  let dataHome = args.dataHome;
  if (!dataHome) {
    try { dataHome = resolveDataHome({ programRoot: ROOT }).home; } catch (error) {
      console.error(`❌ 解析数据根失败：${error?.message ?? error}`);
      process.exit(1);
    }
  }
  const out = args.out || path.join(dataHome, 'mobile', 'pet-assets');
  let plan;
  try { plan = planPetAssetPack({ dataHome }); } catch (error) {
    console.error(`❌ 生成计划失败：${error?.message ?? error}`);
    process.exit(1);
  }
  if (!plan.ok) { console.error(`❌ ${plan.code}：${plan.error}`); process.exit(1); }
  if (args.check) {
    const checked = checkPetAssetPack({ out, plan });
    if (args.json) console.log(JSON.stringify(checked));
    if (!checked.ok) { console.error(`❌ 素材包校验失败：${checked.code} ${checked.error}`); process.exit(1); }
    console.log(`✅ 手机桌宠素材包校验通过：${checked.count} 条 / ${checked.totalBytes} B / 版本 ${checked.version}`);
    return;
  }
  const written = writePetAssetPack({ out, plan });
  if (args.json) console.log(JSON.stringify({ ...plan.summary, ...written }));
  if (!written.ok) { console.error(`❌ 写素材包失败：${written.code} ${written.error ?? ''}`); process.exit(1); }
  console.log(`✅ 手机桌宠素材包已生成：${plan.summary.count} 条 / ${plan.summary.totalBytes} B（写入 ${written.written}，复用 ${written.kept}）/ 版本 ${written.version}`);
  console.log(`   形态：${plan.summary.forms.join('/')}；pro 精选 ${PRO_PHONE_ACTIONS.length} 条；${plan.summary.forms.includes('flash') ? '（自定义/夹具旧源）含兼容 flash 帧' : '无旧 flash 帧（新 flash 见 motion/ flash-next 动作图）'}；鲸鱼双帧`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try { main(); } catch (error) {
    console.error(`❌ 生成手机桌宠素材包失败：${error?.message ?? error}`);
    process.exit(1);
  }
}
