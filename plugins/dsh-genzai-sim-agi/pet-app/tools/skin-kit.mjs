#!/usr/bin/env node
/**
 * P72-S3（R9）皮肤工具包：模板 init / 一键校验 check / 一键打包 pack。
 *
 * 用法（在仓库根执行）：
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <新目录> [--id <id>] [--name <名称>] [--form <形态>]
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <皮肤目录> [--json]
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs pack <皮肤目录> --out <输出目录> [--force] [--json] [--data-home <数据根>]
 *
 * 皮肤目录约定（模板见 pet-app/templates/skin-kit/，手册见 docs/PET-SKIN-PIPELINE.md）：
 *   skin-kit.json       工具包清单（id/name/form/route/license/sources/files/limits/status）
 *   skin.json           运行期皮肤清单（schema 2；必填字段与现有皮肤一致）
 *   motion-graph.json   S1 统一动作图（schema 1, kind genzai.pet-motion-graph）
 *   anchors/<pose>.png  完整人物锚点（透明 PNG，统一画布）
 *   loops/<loop>.webm   姿势循环（透明 VP9/VP8 WebM，24fps 左右）
 *   edges/<edge>.webm   有向过渡（首帧≈源锚点、末帧≈目标锚点）
 *   sources/ledger.json 来源/生成次数/许可记录（字段由 skin-kit.json.sources 校验）
 *   preview.png         预览联系表（可选）
 *
 * 依赖只有 Node + ffmpeg/ffprobe（可用 GENZAI_FFMPEG / GENZAI_FFPROBE 指定；vp9 的 alpha 用 libvpx-vp9 解码）。
 * 不读/不写 data/pet，不联网，不生成素材。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { PET_ASSET_MAX_FILE_BYTES, petAssetSha256, petAssetVersionOf } from '../../../../src/mobile/pet-assets.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..', '..');
const TEMPLATE_DIR = path.join(APP_DIR, 'templates', 'skin-kit');
const require = createRequire(import.meta.url);
const motionGraph = require('../src/motion-graph.js');

export const KIT_SCHEMA = 1;
export const KIT_KIND = 'genzai.pet-skin-kit';
export const MOBILE_PLAN_KIND = 'genzai.pet-skin-mobile-plan';
export const PLACEHOLDER_MARK = 'GENZAI_PLACEHOLDER';
export const KIT_ROUTES = Object.freeze(['video', 'live2d', 'light']);
export const KIT_STATUSES = Object.freeze(['template', 'draft', 'ready']);
export const SOURCE_KINDS = Object.freeze(['original', 'commission', 'generated', 'manual', 'licensed', 'template']);

/** 默认限额/阈值。kit.limits 可覆盖（仅取有限正数；结果里回显生效值）。 */
export const DEFAULT_LIMITS = Object.freeze({
  maxEdgeBytes: 2 * 1024 * 1024,
  maxLoopBytes: 2 * 1024 * 1024,
  maxAnchorBytes: 2 * 1024 * 1024,
  maxTotalBytes: 45 * 1024 * 1024,
  maxDimension: 2048,
  minDimension: 64,
  minFps: 20,
  maxFps: 31,
  minDurationMs: 400,
  maxDurationMs: 8000,
  durationToleranceMs: 90,
  alphaThreshold: 16,
  holeTolerancePx: 2,
  maxUnexpectedHoleRatio: 0.004,
  spillRgbDelta: 96,
  maxSpillRatio: 0.15,
  maxGreenSpillRatio: 0.02,
  maxWhiteFringeRatio: 0.35,
  seamMinIou: 0.88,
  seamMaxMeanDiff: 36,
});

function issue(code, at, message, hint = '') { return { code, path: at, message, hint }; }
function asObject(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
function isNonEmptyString(v) { return typeof v === 'string' && v.trim().length > 0; }
function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
function statFile(file) { try { const s = fs.statSync(file); return s.isFile() ? s : null; } catch { return null; } }
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, missing: true, error: '读不到文件' }; }
  try { return { ok: true, value: JSON.parse(raw) }; } catch (e) { return { ok: false, error: '不是合法 JSON：' + (e && e.message || e) }; }
}
/** 相对路径安全：只允许正斜杠、无 `..`/绝对/盘符，最终仍在 root 内。 */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 240) return '';
  if (rel.includes('\\') || rel.startsWith('/') || rel.includes(':') || rel.includes('\0')) return '';
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return '';
  const base = path.resolve(root);
  const full = path.resolve(base, ...parts);
  if (!full.startsWith(base + path.sep)) return '';
  return full;
}
function anchorSrcOf(anchor) {
  if (isNonEmptyString(anchor)) return anchor;
  const o = asObject(anchor);
  if (!o) return '';
  return isNonEmptyString(o.src) ? o.src : (isNonEmptyString(o.image) ? o.image : '');
}
function isPlaceholder(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, 256, 0);
    return n === 0 || buf.subarray(0, n).toString('utf8').includes(PLACEHOLDER_MARK);
  } catch { return false; } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

function findBin(kind, options) {
  const explicit = kind === 'ffmpeg' ? (options.ffmpeg || process.env.GENZAI_FFMPEG) : (options.ffprobe || process.env.GENZAI_FFPROBE);
  const candidates = [explicit, kind].filter(Boolean);
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      if (r.status === 0 && /ffmpeg|ffprobe/i.test(String(r.stdout || ''))) return { ok: true, bin, version: String(r.stdout).split('\n')[0].trim() };
    } catch { /* next */ }
  }
  return { ok: false, error: `找不到可用的 ${kind}（${candidates.join(' / ')}）` };
}

// ───────────────────────────── 清单/许可/来源（纯结构） ─────────────────────────────

export function validateKitManifest(kit, { root = '' } = {}) {
  const issues = [];
  if (!asObject(kit)) return [issue('KIT_NOT_OBJECT', 'skin-kit.json', 'skin-kit.json 必须是对象', '复制模板：node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <目录>')];
  if (kit.schema !== KIT_SCHEMA) issues.push(issue('KIT_SCHEMA', 'skin-kit.json#/schema', `schema 必须是 ${KIT_SCHEMA}`, '旧模板请重新 init 后迁移字段'));
  if (kit.kind !== KIT_KIND) issues.push(issue('KIT_KIND', 'skin-kit.json#/kind', `kind 必须是 ${KIT_KIND}`));
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(kit.id || ''))) issues.push(issue('KIT_ID_INVALID', 'skin-kit.json#/id', 'id 必须是小写字母开头的 1–32 位小写字母/数字/连字符', '例如 flash-next、my-watercolor-skin'));
  if (!isNonEmptyString(kit.name) || kit.name.length > 60) issues.push(issue('KIT_NAME_INVALID', 'skin-kit.json#/name', 'name 必填（≤60 字）'));
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(String(kit.form || ''))) issues.push(issue('KIT_FORM_INVALID', 'skin-kit.json#/form', 'form 必须是形态 id（小写字母/数字/连字符，≤16）', '新 flash = flash；pro = pro；水彩鲸 = whale'));
  if (!KIT_ROUTES.includes(String(kit.route || ''))) issues.push(issue('KIT_ROUTE_INVALID', 'skin-kit.json#/route', 'route 只能是 video / live2d / light', '视频动作包用 video；pro Live2D 用 live2d；水彩鲸轻量用 light'));
  if (!isNonEmptyString(kit.version) || kit.version.length > 32) issues.push(issue('KIT_VERSION_INVALID', 'skin-kit.json#/version', 'version 必填（≤32 字）'));
  if (!KIT_STATUSES.includes(String(kit.status || ''))) issues.push(issue('KIT_STATUS_INVALID', 'skin-kit.json#/status', 'status 只能是 template / draft / ready'));
  if (kit.status === 'template') issues.push(issue('KIT_STATUS_TEMPLATE', 'skin-kit.json#/status', '这还是模板副本（status=template）', '备齐素材、填好许可/来源后把 status 改成 ready 再校验'));
  if (kit.status === 'draft') issues.push(issue('KIT_STATUS_DRAFT', 'skin-kit.json#/status', '草稿（status=draft）不作为可安装皮肤', '验收完成后把 status 改成 ready'));
  // license
  const lic = asObject(kit.license);
  if (!lic) issues.push(issue('LICENSE_MISSING', 'skin-kit.json#/license', '缺 license 对象', '至少写 name、commercialUse、attribution'));
  else {
    if (!isNonEmptyString(lic.name) || /TODO|TEMPLATE|模板/i.test(String(lic.name))) issues.push(issue('LICENSE_NAME_MISSING', 'skin-kit.json#/license/name', '许可名称缺失或是占位', '写清素材许可（如「原创素材·项目自有」「CC-BY-4.0」）'));
    if (typeof lic.commercialUse !== 'boolean') issues.push(issue('LICENSE_COMMERCIAL_INVALID', 'skin-kit.json#/license/commercialUse', 'commercialUse 必须是布尔值'));
    if (!isNonEmptyString(lic.attribution) || /TODO|TEMPLATE|占位/i.test(String(lic.attribution))) issues.push(issue('LICENSE_ATTRIBUTION_MISSING', 'skin-kit.json#/license/attribution', '缺少署名/来源说明或是占位'));
  }
  // sources
  if (!Array.isArray(kit.sources) || kit.sources.length === 0) issues.push(issue('SOURCES_MISSING', 'skin-kit.json#/sources', '缺 sources 来源记录（至少一条）', '每张图/每段视频的来源、工具、次数、提示词/种子记进来源数组与 sources/ledger.json'));
  else {
    kit.sources.forEach((src, i) => {
      const s = asObject(src); const at = `skin-kit.json#/sources[${i}]`;
      if (!s) { issues.push(issue('SOURCE_INVALID', at, '来源条目必须是对象')); return; }
      if (!SOURCE_KINDS.includes(String(s.kind || ''))) { issues.push(issue('SOURCE_KIND_INVALID', `${at}/kind`, `kind 只能是 ${SOURCE_KINDS.join(' / ')}`)); return; }
      if (s.kind === 'template') { issues.push(issue('SOURCES_PLACEHOLDER', `${at}/kind`, `来源仍是模板占位（第 ${i + 1} 条）`, '换成真实来源：original/commission/generated/manual/licensed')); return; }
      if (!isNonEmptyString(s.note) || /TODO|TEMPLATE|占位/i.test(String(s.note))) issues.push(issue('SOURCE_NOTE_MISSING', `${at}/note`, '来源说明 note 缺失或是占位'));
      if (s.kind === 'generated') {
        if (!isNonEmptyString(s.tool)) issues.push(issue('SOURCE_TOOL_MISSING', `${at}/tool`, '生成来源必须写 tool（模型/服务/版本）'));
        if (!isNonEmptyString(s.prompt)) issues.push(issue('SOURCE_PROMPT_MISSING', `${at}/prompt`, '生成来源必须写 prompt（提示词或其存放路径）'));
        if (!Number.isInteger(s.count) || s.count < 1) issues.push(issue('SOURCE_COUNT_INVALID', `${at}/count`, '生成来源必须写 count（调用次数 ≥1 的整数）'));
      }
      if (!isNonEmptyString(s.tool) && s.kind !== 'original') issues.push(issue('SOURCE_TOOL_MISSING', `${at}/tool`, '非原创来源必须写 tool（工具/渠道/作者）'));
    });
  }
  // files
  const files = asObject(kit.files);
  if (!files) issues.push(issue('KIT_FILES_MISSING', 'skin-kit.json#/files', '缺 files（至少 skin、graph）'));
  else {
    if (!isNonEmptyString(files.skin)) issues.push(issue('KIT_SKIN_PATH_MISSING', 'skin-kit.json#/files/skin', '缺 files.skin'));
    if (kit.route === 'video' && !isNonEmptyString(files.graph)) issues.push(issue('KIT_GRAPH_PATH_MISSING', 'skin-kit.json#/files/graph', '视频动作包必须写 files.graph（motion-graph.json）'));
    for (const key of ['skin', 'graph', 'preview', 'ledger', 'readme']) {
      if (files[key] === undefined || files[key] === '') continue;
      if (!resolveInside(root || '.', String(files[key]))) issues.push(issue('KIT_PATH_UNSAFE', `skin-kit.json#/files/${key}`, `路径必须相对皮肤目录、用正斜杠、不含 ..（得到：${String(files[key])}）`));
    }
  }
  if (kit.limits !== undefined) {
    if (!asObject(kit.limits)) issues.push(issue('KIT_LIMITS_INVALID', 'skin-kit.json#/limits', 'limits 必须是对象'));
    else for (const [k, v] of Object.entries(kit.limits)) {
      if (!(k in DEFAULT_LIMITS)) issues.push(issue('KIT_LIMIT_UNKNOWN', `skin-kit.json#/limits/${k}`, `未知限额项 ${k}`, '只覆盖 DEFAULT_LIMITS 里的数值项'));
      else if (!isFiniteNumber(v) || v < 0) issues.push(issue('KIT_LIMIT_INVALID', `skin-kit.json#/limits/${k}`, '限额必须是 ≥0 的有限数'));
    }
  }
  return issues;
}

function effectiveLimits(kit) {
  const out = { ...DEFAULT_LIMITS };
  const src = asObject(kit && kit.limits) || {};
  for (const k of Object.keys(DEFAULT_LIMITS)) if (isFiniteNumber(src[k]) && src[k] >= 0) out[k] = src[k];
  // 单文件硬上限沿用手机素材契约的 2MiB，不允许通过 limits 放宽到更大。
  out.maxEdgeBytes = Math.min(out.maxEdgeBytes, PET_ASSET_MAX_FILE_BYTES);
  out.maxLoopBytes = Math.min(out.maxLoopBytes, PET_ASSET_MAX_FILE_BYTES);
  out.maxAnchorBytes = Math.min(out.maxAnchorBytes, PET_ASSET_MAX_FILE_BYTES);
  return out;
}

// ───────────────────────────── 图像/视频像素分析 ─────────────────────────────

function opaqueMask(rgba, n, threshold) {
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (rgba[i * 4 + 3] >= threshold) mask[i] = 1;
  return mask;
}
/** 内部透明洞：非透明像素中不与被采样边界 4 连通的那些。 */
function internalHoles(mask, W, H) {
  const n = W * H; const outside = new Uint8Array(n); const stack = [];
  const push = (i) => { if (!mask[i] && !outside[i]) { outside[i] = 1; stack.push(i); } };
  for (let x = 0; x < W; x += 1) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y += 1) { push(y * W); push(y * W + W - 1); }
  while (stack.length) {
    const i = stack.pop(); const x = i % W; const y = (i / W) | 0;
    if (x > 0) push(i - 1); if (x < W - 1) push(i + 1); if (y > 0) push(i - W); if (y < H - 1) push(i + W);
  }
  const holes = new Uint8Array(n); let count = 0;
  for (let i = 0; i < n; i += 1) if (!mask[i] && !outside[i]) { holes[i] = 1; count += 1; }
  return { holes, count };
}
function dilateMask(mask, W, H, radius) {
  let cur = mask;
  for (let r = 0; r < radius; r += 1) {
    const next = new Uint8Array(cur);
    for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
      if (!cur[y * W + x]) continue;
      if (x > 0) next[y * W + x - 1] = 1; if (x < W - 1) next[y * W + x + 1] = 1;
      if (y > 0) next[(y - 1) * W + x] = 1; if (y < H - 1) next[(y + 1) * W + x] = 1;
    }
    cur = next;
  }
  return cur;
}
function compareRgba(a, b, n, threshold) {
  let inter = 0, uni = 0, rgbSum = 0, rgbCnt = 0, alphaSum = 0;
  for (let i = 0; i < n; i += 1) {
    const oa = a[i * 4 + 3] >= threshold; const ob = b[i * 4 + 3] >= threshold;
    if (oa || ob) { uni += 1; if (oa && ob) { inter += 1; rgbSum += Math.abs(a[i * 4] - b[i * 4]) + Math.abs(a[i * 4 + 1] - b[i * 4 + 1]) + Math.abs(a[i * 4 + 2] - b[i * 4 + 2]); rgbCnt += 1; } }
    alphaSum += Math.abs(a[i * 4 + 3] - b[i * 4 + 3]);
  }
  return { iou: uni ? inter / uni : 1, rgbMean: rgbCnt ? rgbSum / (rgbCnt * 3) : 0, alphaMean: alphaSum / n };
}
/** 溢色/边缘：半透明边界像素与邻近不透明像素的平均颜色差；以及偏绿、白边比例。 */
function spillOf(rgba, W, H, limits, sampleStride = 1) {
  const semiLow = Math.max(1, limits.alphaThreshold); const semiHigh = 232;
  let semi = 0, spill = 0, green = 0, white = 0;
  for (let y = 0; y < H; y += sampleStride) for (let x = 0; x < W; x += sampleStride) {
    const i = (y * W + x) * 4; const a = rgba[i + 3];
    if (a <= semiLow || a >= semiHigh) continue;
    semi += 1;
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    if (g > r + 60 && g > b + 45) green += 1;
    if (r >= 245 && g >= 245 && b >= 245) white += 1;
    let sr = 0, sg = 0, sb = 0, c = 0;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const j = (yy * W + xx) * 4; if (rgba[j + 3] >= 245) { sr += rgba[j]; sg += rgba[j + 1]; sb += rgba[j + 2]; c += 1; }
    }
    if (c > 0 && Math.max(Math.abs(r - sr / c), Math.abs(g - sg / c), Math.abs(b - sb / c)) > limits.spillRgbDelta) spill += 1;
  }
  const d = Math.max(1, semi);
  return { semi, spill, green, white, spillRatio: spill / d, greenRatio: green / d, whiteRatio: white / d };
}
function runBin(bin, args, options = {}) {
  const r = spawnSync(bin, args, { encoding: options.buffer ? undefined : 'utf8', maxBuffer: options.maxBuffer || 8 * 1024 * 1024, timeout: options.timeout || 60000, windowsHide: true });
  if (r.error) return { ok: false, error: String(r.error.message || r.error) };
  return { ok: r.status === 0, status: r.status, stdout: r.stdout, stderr: String(r.stderr || '').slice(0, 400) };
}
function probeFile(ffprobe, file) {
  const r = runBin(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  if (!r.ok) return { ok: false, error: (r.stderr || r.error || 'ffprobe 失败').slice(0, 200) };
  try { return { ok: true, info: JSON.parse(r.stdout) }; } catch (e) { return { ok: false, error: 'ffprobe 输出不是 JSON' }; }
}
function parseFps(text) {
  if (!text) return 0;
  const m = /^(\d+)\/(\d+)$/.exec(String(text)); if (m) { const d = Number(m[2]); return d ? Number(m[1]) / d : 0; }
  const n = Number(text); return Number.isFinite(n) ? n : 0;
}
function decodePng(ffmpeg, file, width, height) {
  const r = runBin(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { buffer: true, maxBuffer: Math.max(4 * 1024 * 1024, width * height * 4 + 1024 * 1024) });
  if (!r.ok || !Buffer.isBuffer(r.stdout) || r.stdout.length !== width * height * 4) return { ok: false, error: r.stderr || r.error || `解出字节数 ${r.stdout && r.stdout.length} != ${width * height * 4}` };
  return { ok: true, data: r.stdout };
}
/** 逐帧流式解码视频为 RGBA（vp9 用 libvpx-vp9 才会带 alpha），每帧回调 onFrame。 */
function streamVideoFrames(ffmpeg, file, codec, W, H, onFrame) {
  return new Promise((resolve) => {
    const decoder = codec === 'vp8' ? 'libvpx' : 'libvpx-vp9';
    const frameBytes = W * H * 4;
    const args = ['-v', 'error', '-nostdin', '-c:v', decoder, '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'];
    let child;
    try { child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ ok: false, error: String(e && e.message || e), frames: 0 }); return; }
    let pending = Buffer.alloc(0); let frames = 0; let stderr = ''; let failed = null;
    child.stdout.on('data', (chunk) => {
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= frameBytes) {
          const frame = pending.subarray(0, frameBytes); pending = pending.subarray(frameBytes);
          onFrame(frame, frames); frames += 1;
        }
      } catch (e) { failed = String(e && e.message || e); try { child.kill(); } catch {} }
    });
    child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += String(d); });
    child.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e), frames }));
    child.on('close', (code) => {
      if (failed) return resolve({ ok: false, error: failed, frames });
      if (code !== 0) return resolve({ ok: false, error: (stderr.trim() || `ffmpeg exit ${code}`).slice(0, 240), frames });
      if (pending.length > 0) return resolve({ ok: false, error: `末尾有 ${pending.length} 字节未成整帧`, frames });
      resolve({ ok: true, frames, stderr: stderr.trim().slice(0, 240) });
    });
  });
}

// ───────────────────────────── 校验主流程 ─────────────────────────────

/**
 * 校验一个皮肤目录。
 * @param {string} kitDir
 * @param {{ffmpeg?:string, ffprobe?:string, skipMedia?:boolean}} [options]
 */
export async function checkKit(kitDir, options = {}) {
  const root = path.resolve(String(kitDir || ''));
  const issues = []; const warnings = []; const info = { kitId: '', form: '', route: '', anchors: {}, loops: [], edges: [], totals: { bytes: 0, files: 0 }, framesDecoded: 0 };
  const add = (code, at, message, hint = '') => issues.push(issue(code, at, message, hint));
  const kitRead = readJson(path.join(root, 'skin-kit.json'));
  if (!kitRead.ok) {
    add('KIT_MISSING', 'skin-kit.json', `皮肤目录缺少/读不了 skin-kit.json（${kitRead.error}）`, '从模板新建：node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <目录>；或确认传入的是皮肤目录');
    return { ok: false, kitId: '', root, issues, warnings, info };
  }
  const kit = kitRead.value;
  const structural = validateKitManifest(kit, { root }); issues.push(...structural);
  if (!asObject(kit)) return { ok: false, kitId: '', root, issues, warnings, info };
  info.kitId = String(kit.id || ''); info.form = String(kit.form || ''); info.route = String(kit.route || '');
  const limits = effectiveLimits(kit); info.limits = limits;
  const files = asObject(kit.files) || {};
  if (info.route !== 'video') {
    // 轻量路线（Live2D 微调 / 水彩鲸）：本工具只校验清单/许可/来源/引用文件存在与哈希；不做视频逐帧 QC（由各自的既有 gate 负责）。
    warnings.push(issue('MEDIA_QC_SKIPPED_ROUTE', 'skin-kit.json#/route', `route=${info.route}：不做动作图/视频逐帧 QC（沿用各自既有验证）`, '视频动作包请用 route=video'));
    const skinRel = isNonEmptyString(files.skin) ? files.skin : '';
    const skinFull = resolveInside(root, skinRel);
    if (!skinFull || !statFile(skinFull) || isPlaceholder(skinFull)) add('KIT_SKIN_MISSING', `files/${skinRel}`, 'skin.json 缺失、是占位或路径越界', '把运行期皮肤清单放进皮肤目录并填 files.skin');
    else {
      const sr = readJson(skinFull);
      if (!sr.ok || !asObject(sr.value)) add('SKIN_JSON_INVALID', skinRel, 'skin.json 不是合法 JSON 对象');
      else {
        if (sr.value.id !== kit.id) add('SKIN_ID_MISMATCH', `${skinRel}#/id`, `skin.id=${sr.value.id} 与 kit.id=${kit.id} 不一致`);
        const sl = asObject(sr.value.license);
        if (!sl || !isNonEmptyString(sl.name)) add('SKIN_LICENSE_MISSING', `${skinRel}#/license`, 'skin.json 缺 license.name');
        else if (asObject(kit.license) && sl.name !== kit.license.name) warnings.push(issue('SKIN_LICENSE_DIFFERS', `${skinRel}#/license/name`, 'skin.json 的许可名与 skin-kit.json 不一致', '两处写同一个名称'));
      }
    }
    for (const key of ['preview', 'ledger']) {
      if (!isNonEmptyString(files[key])) continue;
      const full = resolveInside(root, files[key]);
      if (!full || !statFile(full)) add('KIT_FILE_MISSING', `files/${files[key]}`, `${files[key]} 不存在`, `把 ${key} 文件放到 ${files[key]}`);
      else if (isPlaceholder(full)) add('PLACEHOLDER_ASSET', `files/${files[key]}`, `${files[key]} 还是模板占位`, '替换为真实内容');
    }
    const ok = issues.length === 0;
    return { ok, kitId: info.kitId, root, issues, warnings, info };
  }

  // ── route=video：skin.json + 动作图 + 素材逐项 QC ──
  const skinRel = isNonEmptyString(files.skin) ? String(files.skin) : 'skin.json';
  const skinFull = resolveInside(root, skinRel);
  let skin = null;
  if (!skinFull) add('KIT_PATH_UNSAFE', `files/${skinRel}`, 'files.skin 路径不安全'); 
  else {
    const sr = readJson(skinFull);
    if (!sr.ok) add('KIT_SKIN_MISSING', skinRel, `读不到 skin.json（${sr.error}）`, '把运行期皮肤清单放进皮肤目录并填 files.skin');
    else if (!asObject(sr.value)) add('SKIN_JSON_INVALID', skinRel, 'skin.json 必须是 JSON 对象');
    else {
      skin = sr.value;
      if (skin.schema !== 2) add('SKIN_SCHEMA', `${skinRel}#/schema`, 'skin.json schema 必须是 2');
      if (skin.id !== kit.id) add('SKIN_ID_MISMATCH', `${skinRel}#/id`, `skin.id=${skin.id} 与 kit.id=${kit.id} 不一致`, '两处写同一个 id');
      if (!isNonEmptyString(skin.name)) add('SKIN_NAME_MISSING', `${skinRel}#/name`, 'skin.json 缺 name');
      if (skin.form !== undefined && skin.form !== kit.form) add('SKIN_FORM_MISMATCH', `${skinRel}#/form`, `skin.form=${skin.form} 与 kit.form=${kit.form} 不一致`);
      const sl = asObject(skin.license);
      if (!sl) add('SKIN_LICENSE_MISSING', `${skinRel}#/license`, 'skin.json 缺 license 对象');
      else {
        if (!isNonEmptyString(sl.name)) add('SKIN_LICENSE_MISSING', `${skinRel}#/license/name`, 'skin.json 缺 license.name');
        if (typeof sl.commercialUse !== 'boolean') add('SKIN_LICENSE_MISSING', `${skinRel}#/license/commercialUse`, 'skin.json 缺 license.commercialUse（布尔）');
        if (!isNonEmptyString(sl.attribution)) add('SKIN_LICENSE_MISSING', `${skinRel}#/license/attribution`, 'skin.json 缺 license.attribution');
        if (asObject(kit.license) && isNonEmptyString(sl.name) && sl.name !== kit.license.name) add('SKIN_LICENSE_MISMATCH', `${skinRel}#/license/name`, 'skin.json 与 skin-kit.json 的许可名称不一致', '两处写同一个名称/commercialUse');
        if (asObject(kit.license) && typeof sl.commercialUse === 'boolean' && sl.commercialUse !== kit.license.commercialUse) add('SKIN_LICENSE_MISMATCH', `${skinRel}#/license/commercialUse`, 'skin.json 与 skin-kit.json 的 commercialUse 不一致');
      }
      if (!asObject(skin.backends) || !asObject(skin.backends.frame)) add('SKIN_BACKENDS_MISSING', `${skinRel}#/backends/frame`, 'skin.json 缺 backends.frame（视频动作包的运行期后端）');
      if (!asObject(skin.actions)) add('SKIN_ACTIONS_MISSING', `${skinRel}#/actions`, 'skin.json 缺 actions 对象');
    }
  }

  // 动作图（S1 内核校验）
  const graphRel = isNonEmptyString(files.graph) ? String(files.graph) : 'motion-graph.json';
  const graphFull = resolveInside(root, graphRel);
  let graph = null;
  if (!graphFull) add('KIT_PATH_UNSAFE', `files/${graphRel}`, 'files.graph 路径不安全');
  else {
    const gr = readJson(graphFull);
    if (!gr.ok) add('GRAPH_MISSING', graphRel, `读不到动作图（${gr.error}）`, '视频动作包必须有 motion-graph.json（schema 1）');
    else {
      const v = motionGraph.validateGraph(gr.value);
      if (!v.ok) for (const e of v.errors) add('GRAPH_' + String(e.code || 'INVALID').replace(/^GRAPH_/, ''), `${graphRel}#${e.path || ''}`, e.message || String(e.code), e.hint || '按 S1 规范 motion-graph-check 修好再校验');
      else graph = motionGraph.normalizeGraph(gr.value);
    }
  }
  if (graph) {
    const cat = motionGraph.graphCatalog(graph);
    info.graph = { id: cat.graphId, rev: cat.graphRev, poses: cat.poses.length, loops: cat.poses.reduce((n, p) => n + p.loops.length, 0), edges: cat.edges.length, routes: cat.routes.length };
    const caps = asObject(graph.capabilities);
    if (!caps) add('CAPABILITIES_MISSING', `${graphRel}#/capabilities`, '正式皮肤必须写明确的 capabilities', '至少写 kit.form 形态的 poses/edges/routes；不写=开放图只用于测试');
    else if (!asObject(caps[kit.form])) add('CAPABILITY_FORM_MISSING', `${graphRel}#/capabilities/${kit.form}`, `capabilities 里没有形态 ${kit.form}`, '给本形态声明可播的 poses/edges/routes');
    else {
      const cap = caps[kit.form];
      if (!Array.isArray(cap.poses) || cap.poses.length === 0) add('CAPABILITY_EMPTY', `${graphRel}#/capabilities/${kit.form}/poses`, `形态 ${kit.form} 的 poses 为空（该形态没有动作图能力）`, '视频动作包必须列出至少一个姿势（含安全姿势）');
      else {
        // 形态子图：从安全姿势出发、只走本形态声明的有向边，检查可达性；并检查每条路线/循环都有可用素材引用。
        const allowedPoses = new Set(cap.poses);
        const allowedEdges = (Array.isArray(cap.edges) ? cap.edges : []).filter((id) => { const e = graph.edges.find((x) => x.id === id); return e && allowedPoses.has(e.from) && allowedPoses.has(e.to); });
        const seen = new Set([graph.safetyPose]); const queue = [graph.safetyPose];
        while (queue.length) { const cur = queue.shift(); for (const id of allowedEdges) { const e = graph.edges.find((x) => x.id === id); if (e.from === cur && !seen.has(e.to)) { seen.add(e.to); queue.push(e.to); } } }
        for (const pid of cap.poses) if (!seen.has(pid)) add('CAPABILITY_POSE_UNREACHABLE', `${graphRel}#/capabilities/${kit.form}/poses/${pid}`, `姿势 ${pid} 在形态 ${kit.form} 的能力子图里从安全姿势 ${graph.safetyPose} 不可达`, '为它加入口的已验边，或从 capabilities 移除');
        const routes = Array.isArray(cap.routes) ? cap.routes : [];
        if (cat.routes.length && !routes.length) warnings.push(issue('CAPABILITY_NO_ROUTE', `${graphRel}#/capabilities/${kit.form}/routes`, `形态 ${kit.form} 没有任何命名路线（图里写了 ${cat.routes.length} 条）`, '若皮肤需要小剧场/路线，把已验路线列进 capabilities'));
      }
    }
    // 额外：图里的每条 pose 必须有明确 anchor 与 loops（S1 已校验结构；这里补素材层）
    for (const node of graph.nodes) {
      const aSrc = anchorSrcOf(node.anchor);
      if (!aSrc || !resolveInside(root, aSrc)) add('ANCHOR_PATH_UNSAFE', `${graphRel}#/nodes/${node.id}/anchor`, `姿势 ${node.id} 的锚点路径为空或越界（${aSrc || '空'}）`, '用相对皮肤目录的路径，如 anchors/idle.png');
    }
  }

  // 素材工具
  let ffmpegInfo = null, ffprobeInfo = null;
  if (!options.skipMedia) {
    ffmpegInfo = findBin('ffmpeg', options); ffprobeInfo = findBin('ffprobe', options);
    if (!ffmpegInfo.ok) add('FFMPEG_MISSING', 'tools/ffmpeg', ffmpegInfo.error, '安装 ffmpeg/ffprobe 并加入 PATH（或设 GENZAI_FFMPEG / GENZAI_FFPROBE）；没有工具时不会假装视频通过');
    if (!ffprobeInfo.ok) add('FFPROBE_MISSING', 'tools/ffprobe', ffprobeInfo.error, '安装 ffmpeg/ffprobe 并加入 PATH（或设 GENZAI_FFPROBE）');
  }
  if (graph) {
    const mediaReady = options.skipMedia ? false : (ffmpegInfo && ffmpegInfo.ok && ffprobeInfo && ffprobeInfo.ok);
    if (options.skipMedia) warnings.push(issue('MEDIA_CHECKS_SKIPPED', 'tools', '--skip-media：只做了结构校验，未解码任何素材（结果不能当验片通过）'));
    const safe = (rel) => resolveInside(root, rel);

    // 1) 锚点：PNG 解码/尺寸/透明通道/anchor 声明一致
    let canvas = null; const anchorCache = new Map(); const anchorRefs = [];
    if (graph) for (const node of graph.nodes) {
      const rel = anchorSrcOf(node.anchor); const at = `${graphRel}#/nodes/${node.id}/anchor`; const full = safe(rel);
      if (!full) { if (rel) add('ANCHOR_PATH_UNSAFE', at, `锚点路径越界/不安全：${rel}`); continue; }
      const st = statFile(full);
      if (!st) { add('ANCHOR_MISSING', rel, `姿势 ${node.id} 的锚点文件不存在：${rel}`, `把完整人物透明 PNG 放到皮肤目录的 ${rel}`); continue; }
      anchorRefs.push({ poseId: node.id, rel, full, st, at });
      if (st.size === 0 || isPlaceholder(full)) { add('PLACEHOLDER_ASSET', rel, `锚点 ${rel} 还是模板占位/空文件（姿势 ${node.id}）`, '换成真实透明 PNG 后重跑校验'); continue; }
      if (st.size > limits.maxAnchorBytes) add('ANCHOR_BYTES_OVER_LIMIT', rel, `锚点 ${rel} 体积 ${st.size}B 超过上限 ${limits.maxAnchorBytes}B`, '压缩/降采样锚点，或在不超硬上限下调整 kit.limits.maxAnchorBytes');
      if (typeof node.anchor === 'object' && node.anchor.sha256 && node.anchor.sha256 !== sha256File(full)) add('ANCHOR_SHA256_MISMATCH', `${at}/sha256`, `锚点 ${rel} 内容哈希与图里声明的 sha256 不一致`, '重新计算哈希并回填图，或确认素材没有被误替换');
      if (!mediaReady) continue;
      const pr = probeFile(ffprobeInfo.bin, full);
      if (!pr.ok) { add('ANCHOR_DECODE_FAILED', rel, `锚点 ${rel} 不是可解码 PNG：${pr.error}`); continue; }
      const vs = (pr.info.streams || []).find((s) => s.codec_type === 'video');
      if (!vs) { add('ANCHOR_DECODE_FAILED', rel, `锚点 ${rel} 没有图像流`); continue; }
      const W = Number(vs.width), H = Number(vs.height);
      if (!(W > 0 && H > 0)) { add('ANCHOR_DECODE_FAILED', rel, `锚点 ${rel} 尺寸读不出`); continue; }
      if (!canvas) canvas = { width: W, height: H };
      if (W !== canvas.width || H !== canvas.height) add('CANVAS_MISMATCH', rel, `锚点 ${rel} 画布 ${W}x${H} 与统一画布 ${canvas.width}x${canvas.height} 不一致`, '所有锚点/循环/过渡统一同一画布尺寸与脚底锚点');
      if (W < limits.minDimension || H < limits.minDimension || W > limits.maxDimension || H > limits.maxDimension) add('ANCHOR_DIMENSIONS', rel, `锚点 ${rel} 尺寸 ${W}x${H} 超出允许范围 ${limits.minDimension}–${limits.maxDimension}px`);
      const hasAlpha = /a/i.test(String(vs.pix_fmt || '').replace(/^(rgb|bgr|yuv|gray)/, '')) || /^(rgba|bgra|argb|abgr|ya|yuva|pal8)/.test(String(vs.pix_fmt || ''));
      if (!hasAlpha) add('ANCHOR_NO_ALPHA', rel, `锚点 ${rel} 没有透明通道（pix_fmt=${vs.pix_fmt}）`, '导出为透明背景 RGBA PNG，不要用白底/黑底 JPG 改后缀');
      const dec = decodePng(ffmpegInfo.bin, full, W, H);
      if (!dec.ok) { add('ANCHOR_DECODE_FAILED', rel, `锚点 ${rel} 解码失败：${dec.error}`); continue; }
      const n = W * H; const opaque = opaqueMask(dec.data, n, limits.alphaThreshold); let opaqueCount = 0; for (let i = 0; i < n; i += 1) opaqueCount += opaque[i];
      if (opaqueCount < n * 0.01) add('ANCHOR_EMPTY', rel, `锚点 ${rel} 几乎全透明（不透明像素 ${opaqueCount}/${n}）`, '确认导出没有丢失人物图层');
      const holes = internalHoles(opaque, W, H);
      if (typeof node.anchor === 'object' && node.anchor.width !== undefined && Number(node.anchor.width) !== W) add('ANCHOR_SIZE_MISMATCH', `${at}/width`, `图里声明宽 ${node.anchor.width} 与实际 PNG 宽 ${W} 不一致`);
      if (typeof node.anchor === 'object' && node.anchor.height !== undefined && Number(node.anchor.height) !== H) add('ANCHOR_SIZE_MISMATCH', `${at}/height`, `图里声明高 ${node.anchor.height} 与实际 PNG 高 ${H} 不一致`);
      anchorCache.set(node.id, { W, H, rgba: Buffer.from(dec.data), opaque, opaqueCount, holes: holes.holes, holeCount: holes.count, allowed: dilateMask(holes.holes, W, H, limits.holeTolerancePx), rel });
      info.anchors[node.id] = { file: rel, width: W, height: H, bytes: st.size, opaqueRatio: +(opaqueCount / n).toFixed(4), anchorInternalHolesPx: holes.count };
    }
    if (canvas) info.canvas = canvas;

    // 2) 循环与过渡（只验 kit.form 声明的能力里的；保证"能播的必验过"）
    const cap = graph && asObject(graph.capabilities) && asObject(graph.capabilities[kit.form]) ? graph.capabilities[kit.form] : null;
    const posesById = new Map(graph.nodes.map((n) => [n.id, n])); const loopsById = new Map(); for (const n of graph.nodes) for (const l of n.loops) loopsById.set(l.id, { loop: l, node: n });
    const edgesById = new Map(graph.edges.map((e) => [e.id, e])); const routesById = new Map(graph.routes.map((r) => [r.id, r]));
    const declaredLoops = cap && Array.isArray(cap.loops) ? cap.loops : (cap ? (cap.poses || []).flatMap((pid) => (posesById.get(pid) || { loops: [] }).loops.map((l) => l.id)) : []);
    const declaredEdges = cap && Array.isArray(cap.edges) ? cap.edges : [];
    const declaredRoutes = cap && Array.isArray(cap.routes) ? cap.routes : [];
    if (cap && mediaReady === false && !options.skipMedia) warnings.push(issue('MEDIA_CHECKS_SKIPPED', 'tools', '素材工具不可用，视频/锚点逐帧 QC 未执行'));

    const checkClip = async (kind, id, rel, declared, graphAt, opts) => {
      const at = `${graphRel}#${graphAt}`; const out = { kind, id, file: rel, declaredMs: Number(declared.durationMs) };
      const full = safe(rel);
      if (!full) { add('CLIP_PATH_UNSAFE', rel || at, `${kind} ${id} 的素材路径为空/越界（${rel || '空'}）`, '用相对皮肤目录的正斜杠路径'); return out; }
      const st = statFile(full);
      if (!st) { add('CLIP_MISSING', rel, `${kind} ${id} 的素材文件不存在：${rel}`, `把成片放到皮肤目录的 ${rel}`); return out; }
      out.bytes = st.size;
      if (st.size === 0 || isPlaceholder(full)) { add('PLACEHOLDER_ASSET', rel, `${kind} ${id} 的素材 ${rel} 还是模板占位/空文件`, '换成真实成片（透明 WebM/PNG）后重跑校验；未验过的素材不会放进包'); return out; }
      out.sha256 = sha256File(full); info.totals.files += 1; info.totals.bytes += st.size;
      const maxBytes = kind === 'edge' ? limits.maxEdgeBytes : limits.maxLoopBytes;
      if (st.size > maxBytes) add('BYTES_OVER_LIMIT', rel, `${kind} ${id} 体积 ${st.size}B 超过上限 ${maxBytes}B`, '压到上限内（降码率/时长/分辨率）或经确认后调整 kit.limits');
      if (declared.sha256 && declared.sha256 !== out.sha256) add('SHA256_MISMATCH', `${at}/sha256`, `${kind} ${id} 的图声明 sha256 与实际文件不一致`, '重新计算哈希回填图，或确认素材没被替换');
      if (declared.bytes !== undefined && Number(declared.bytes) !== st.size) add('BYTES_MISMATCH', `${at}/bytes`, `${kind} ${id} 的图声明 bytes=${declared.bytes} 与实际 ${st.size} 不一致`, '回填实际字节数');
      if (!(declared.durationMs > 0)) return out;
      if (!mediaReady) return out;
      const refs = opts.refs; // {startPose, endPose}
      const startA = refs && refs.startPose ? anchorCache.get(refs.startPose) : null; const endA = refs && refs.endPose ? anchorCache.get(refs.endPose) : null;
      const isPng = /\.png$/i.test(rel);
      const pr = probeFile(ffprobeInfo.bin, full);
      if (!pr.ok) { add('CLIP_DECODE_FAILED', rel, `${kind} ${id} 不是可解码媒体：${pr.error}`); return out; }
      const streams = pr.info.streams || []; const vs = streams.find((s) => s.codec_type === 'video');
      if (!vs) { add('CLIP_DECODE_FAILED', rel, `${kind} ${id} 没有视频流`); return out; }
      if (streams.some((s) => s.codec_type === 'audio')) add('AUDIO_NOT_ALLOWED', rel, `${kind} ${id} 带音轨（成片必须无声）`, '用 -an 去掉音轨后重新导出');
      const W = Number(vs.width), H = Number(vs.height); out.width = W; out.height = H;
      if (canvas && (W !== canvas.width || H !== canvas.height)) add('CANVAS_MISMATCH', rel, `${kind} ${id} 画布 ${W}x${H} 与统一画布 ${canvas.width}x${canvas.height} 不一致`, '素材必须与锚点同画布，避免上屏缩放/脚底错位');
      if (W < limits.minDimension || H < limits.minDimension || W > limits.maxDimension || H > limits.maxDimension) add('CLIP_DIMENSIONS', rel, `${kind} ${id} 尺寸 ${W}x${H} 超出允许范围 ${limits.minDimension}–${limits.maxDimension}px`);
      if (isPng) {
        if (kind === 'edge') { add('EDGE_MUST_BE_VIDEO', rel, `有向边 ${id} 必须是 WebM 视频，不能是静态 PNG`); return out; }
        out.media = 'static-image'; out.codec = 'png';
        const dec = decodePng(ffmpegInfo.bin, full, W, H);
        if (!dec.ok) { add('CLIP_DECODE_FAILED', rel, `${kind} ${id} PNG 解码失败：${dec.error}`); return out; }
        if (startA && startA.W === W && startA.H === H) { const m = compareRgba(dec.data, startA.rgba, W * H, limits.alphaThreshold); out.seamStart = { iou: +m.iou.toFixed(4), rgbMean: +m.rgbMean.toFixed(2) }; if (m.iou < limits.seamMinIou || m.rgbMean > limits.seamMaxMeanDiff) add('SEAM_LOOP_ANCHOR_DRIFT', rel, `静图循环 ${id} 与姿势锚点不一致（IoU ${m.iou.toFixed(3)}，RGB 均差 ${m.rgbMean.toFixed(1)}）`, '静图循环请直接用该姿势锚点 PNG，或改回视频循环'); }
        if (declared.durationMs < limits.minDurationMs || declared.durationMs > limits.maxDurationMs) add('DURATION_OUT_OF_RANGE', `${at}/durationMs`, `循环时长 ${declared.durationMs}ms 超出 ${limits.minDurationMs}–${limits.maxDurationMs}ms`);
        info.loops.push(out); return out;
      }
      // 视频
      if (!/webm/.test(String(pr.info.format && pr.info.format.format_name || ''))) add('CONTAINER_NOT_WEBM', rel, `${kind} ${id} 不是 WebM 容器（${pr.info.format && pr.info.format.format_name}）`, '导出透明 VP9/VP8 WebM（-c:v libvpx-vp9 -pix_fmt yuva420p）');
      out.codec = String(vs.codec_name || '');
      if (!['vp9', 'vp8'].includes(out.codec)) add('CODEC_UNSUPPORTED', rel, `${kind} ${id} 编码 ${out.codec} 不是 vp9/vp8`, '用透明 VP9 WebM（24fps 左右）');
      const alphaMode = vs.tags && String(vs.tags.alpha_mode || (vs.tags.ALPHA_MODE || ''));
      const hasAlpha = alphaMode === '1' || /^(yuva|rgba|bgra|ya)/.test(String(vs.pix_fmt || '')) || /a/i.test(String(vs.pix_fmt || '').replace(/^(yuv|rgb)/, ''));
      out.alpha = hasAlpha;
      if (!hasAlpha) add('ALPHA_MISSING', rel, `${kind} ${id} 没有透明通道（codec=${out.codec}, pix_fmt=${vs.pix_fmt}, alpha_mode=${alphaMode || '无'}）`, '导出时保留 alpha（libvpx-vp9 + -pix_fmt yuva420p + -auto-alt-ref 0）；不要用黑底/绿幕片冒充透明成片');
      out.fps = +parseFps(vs.avg_frame_rate || vs.r_frame_rate).toFixed(3);
      if (!(out.fps >= limits.minFps && out.fps <= limits.maxFps)) add('FPS_OUT_OF_RANGE', rel, `${kind} ${id} 帧率 ${out.fps}fps 超出 ${limits.minFps}–${limits.maxFps}fps`, '目标 24fps；改帧率后重新导出并同步 durationMs');
      const measuredMs = Math.round((Number(pr.info.format && pr.info.format.duration) || Number(vs.duration) || (out.fps ? 0 : 0)) * 1000);
      out.measuredMs = measuredMs;
      const tol = Math.max(limits.durationToleranceMs, out.fps ? (1500 / out.fps) : 0);
      if (measuredMs > 0 && Math.abs(measuredMs - declared.durationMs) > tol) add('DURATION_MISMATCH', `${at}/durationMs`, `${kind} ${id} 实测时长 ${measuredMs}ms 与图声明 ${declared.durationMs}ms 相差超过 ${Math.round(tol)}ms`, '回填实测 durationMs（内核按它结算到站/整圈），或重新导出对齐时长');
      if (measuredMs < limits.minDurationMs || measuredMs > limits.maxDurationMs) add('DURATION_OUT_OF_RANGE', `${at}/durationMs`, `${kind} ${id} 时长 ${measuredMs}ms 超出 ${limits.minDurationMs}–${limits.maxDurationMs}ms`, '剪到允许范围（循环/过渡一般 0.4–8 秒）');
      if (!hasAlpha || !['vp9', 'vp8'].includes(out.codec)) return out;
      // 解码 + 逐帧指标
      const n = W * H;
      const allowed = new Uint8Array(n);
      const anchorList = [startA, endA].filter(Boolean);
      for (const a of anchorList) if (a.W === W && a.H === H) for (let i = 0; i < n; i += 1) allowed[i] |= a.allowed[i];
      const spillEvery = n > 250000 ? 3 : 1;
      let frames = 0; let maxHolePx = 0, maxHoleRatio = 0, maxHoleFrame = -1, holeFrames = 0; let spillMax = 0, greenMax = 0, whiteMax = 0; let first = null, last = null; let firstSpill = null, lastSpill = null;
      const res = await streamVideoFrames(ffmpegInfo.bin, full, out.codec, W, H, (frame, idx) => {
        frames = idx + 1; const snap = Buffer.from(frame);
        if (idx === 0) first = snap; last = snap;
        // 内部洞：用帧自带的不透明掩码，统计不属于任一锚点允许洞（膨胀后）的内部透明像素
        const opaque = opaqueMask(snap, n, limits.alphaThreshold); const holes = internalHoles(opaque, W, H);
        { let unexpected = 0; const h = holes.holes; for (let i = 0; i < n; i += 1) if (h[i] && !allowed[i]) unexpected += 1; if (unexpected > 0) holeFrames += 1; if (unexpected > maxHolePx) { maxHolePx = unexpected; maxHoleFrame = idx; } }
        if (idx % spillEvery === 0) { const sp = spillOf(snap, W, H, limits, 1); if (sp.spillRatio > spillMax) spillMax = sp.spillRatio; if (sp.greenRatio > greenMax) greenMax = sp.greenRatio; if (sp.whiteRatio > whiteMax) whiteMax = sp.whiteRatio; if (idx === 0) firstSpill = sp; lastSpill = sp; }
      });
      info.framesDecoded += frames;
      out.frames = frames;
      if (!res.ok) { add('CLIP_DECODE_FAILED', rel, `${kind} ${id} 视频无法完整解码：${res.error}`, '重新导出成片；坏片/截断片不入库'); return out; }
      if (frames < 2) { add('CLIP_TOO_SHORT', rel, `${kind} ${id} 解码后只有 ${frames} 帧`, '至少 2 帧'); return out; }
      if (startA && first && startA.W === W && startA.H === H) { const m = compareRgba(first, startA.rgba, n, limits.alphaThreshold); out.seamStart = { iou: +m.iou.toFixed(4), rgbMean: +m.rgbMean.toFixed(2) }; const code = kind === 'edge' ? 'SEAM_EDGE_START_DRIFT' : 'SEAM_LOOP_ANCHOR_DRIFT'; if (m.iou < limits.seamMinIou || m.rgbMean > limits.seamMaxMeanDiff) add(code, rel, `${kind} ${id} 首帧对不上${kind === 'edge' ? '源' : '本姿势'}锚点（IoU ${m.iou.toFixed(3)} < ${limits.seamMinIou} 或 RGB 均差 ${m.rgbMean.toFixed(1)} > ${limits.seamMaxMeanDiff}）`, '复核首尾帧/画布/脚底锚点，重新导出或替换锚点；不修好不列为可调度'); }
      else if (!startA) add('SEAM_REF_MISSING', rel, `${kind} ${id} 缺少可比较的${kind === 'edge' ? '源' : '姿势'}锚点像素，首帧对齐未验`, '确认锚点可通过校验');
      if (endA && last && endA.W === W && endA.H === H) { const m = compareRgba(last, endA.rgba, n, limits.alphaThreshold); out.seamEnd = { iou: +m.iou.toFixed(4), rgbMean: +m.rgbMean.toFixed(2) }; const code = kind === 'edge' ? 'SEAM_EDGE_END_DRIFT' : 'SEAM_LOOP_ANCHOR_DRIFT'; if (m.iou < limits.seamMinIou || m.rgbMean > limits.seamMaxMeanDiff) add(code, rel, `${kind} ${id} 末帧对不上${kind === 'edge' ? '目标' : '本姿势'}锚点（IoU ${m.iou.toFixed(3)}，RGB 均差 ${m.rgbMean.toFixed(1)}）`, '复核尾帧/锚点画布/脚底对齐并重新导出；循环首尾都应回到同一锚点'); }
      else if (!endA) add('SEAM_REF_MISSING', rel, `${kind} ${id} 缺少可比较的${kind === 'edge' ? '目标' : '姿势'}锚点像素，末帧对齐未验`, '确认锚点可通过校验');
      if (kind === 'loop' && first && last) { const m = compareRgba(first, last, n, limits.alphaThreshold); out.wrap = { iou: +m.iou.toFixed(4), rgbMean: +m.rgbMean.toFixed(2) }; if (m.iou < limits.seamMinIou || m.rgbMean > limits.seamMaxMeanDiff) add('LOOP_WRAP_DRIFT', rel, `循环 ${id} 首末帧彼此对不上（IoU ${m.iou.toFixed(3)}，RGB 均差 ${m.rgbMean.toFixed(1)}）`, '循环首末必须对齐同一锚点，避免每圈跳帧'); }
      // 内部洞（排除锚点自身允许的洞，容差 = holeTolerancePx 膨胀）
      {
        const opaqueCount = startA ? startA.opaqueCount : (endA ? endA.opaqueCount : n);
        out.maxUnexpectedHolePx = maxHolePx; out.unexpectedHoleRatio = +(maxHolePx / Math.max(1, opaqueCount)).toFixed(5); out.unexpectedHoleFrame = maxHoleFrame; out.holeFrames = holeFrames;
        if (maxHolePx > 3 && out.unexpectedHoleRatio > limits.maxUnexpectedHoleRatio) add('INTERNAL_HOLE', rel, `${kind} ${id} 第 ${maxHoleFrame} 帧附近出现内部透明洞 ${maxHolePx}px（占锚点不透明像素 ${(out.unexpectedHoleRatio * 100).toFixed(2)}% > ${(limits.maxUnexpectedHoleRatio * 100).toFixed(2)}%）`, '不要拆层/不要靠透明洞藏缺口；用完整关键帧重做该段，或换边/换姿态；不要用调高阈值硬放行');
      }
      out.spill = { maxSpillRatio: +spillMax.toFixed(4), maxGreenRatio: +greenMax.toFixed(4), maxWhiteRatio: +whiteMax.toFixed(4) };
      if (spillMax > limits.maxSpillRatio) add('SPILL_EDGE', rel, `${kind} ${id} 边缘溢色/脏边比例 ${(spillMax * 100).toFixed(1)}% > ${(limits.maxSpillRatio * 100).toFixed(1)}%`, '回到原片重新抠像/去底色、去溢色（绿边/白边/黑底），不要直接压进透明 WebM');
      if (greenMax > limits.maxGreenSpillRatio) add('SPILL_GREEN', rel, `${kind} ${id} 半透明边缘偏绿比例 ${(greenMax * 100).toFixed(1)}% > ${(limits.maxGreenSpillRatio * 100).toFixed(1)}%`, '去绿幕溢色（despill）后再导出');
      if (whiteMax > limits.maxWhiteFringeRatio) add('SPILL_WHITE', rel, `${kind} ${id} 半透明边缘白边比例 ${(whiteMax * 100).toFixed(1)}% > ${(limits.maxWhiteFringeRatio * 100).toFixed(1)}%`, '去白边/改预乘与去底色后重新导出');
      return out;
    };

    // 循环
    for (const lid of declaredLoops) {
      const rec = loopsById.get(lid); if (!rec) { add('LOOP_UNKNOWN_IN_CAPABILITY', `${graphRel}#/capabilities/${kit.form}/loops/${lid}`, `能力声明引用了不存在的循环 ${lid}`, 'S1 校验应已拦住；检查 capabilities'); continue; }
      const rel = rec.loop.src; const gAt = `/nodes/${rec.node.id}/loops/${rec.loop.id}`;
      const out = await checkClip('loop', lid, rel, rec.loop, gAt, { refs: { startPose: rec.node.id, endPose: rec.node.id } });
      info.loops.push(out);
    }
    // 已声明姿势但不在 declaredLoops（cap.loops 显式列出时漏了某姿势的循环）→ S1 会报 CAPABILITY_POSE_NO_LOOP；这里补提示
    // 有向边
    for (const eid of declaredEdges) {
      const e = edgesById.get(eid); if (!e) { add('EDGE_UNKNOWN_IN_CAPABILITY', `${graphRel}#/capabilities/${kit.form}/edges/${eid}`, `能力声明引用了不存在的边 ${eid}`); continue; }
      const rel = e.src; const gAt = `/edges/${(graph.edges.findIndex((x) => x.id === eid))}`;
      const out = await checkClip('edge', eid, rel, e, gAt, { refs: { startPose: e.from, endPose: e.to } });
      info.edges.push(out);
    }
    // 路线：S1 validateGraph 已校验交替/连通/终点/循环；这里补一条能力层复核（路线所用边/姿势都在本形态能力里）
    for (const rid of declaredRoutes) { if (!routesById.has(rid)) add('ROUTE_UNKNOWN_IN_CAPABILITY', `${graphRel}#/capabilities/${kit.form}/routes/${rid}`, `能力声明引用了不存在的路线 ${rid}`); }
    // 总体积
    if (info.totals.bytes > limits.maxTotalBytes) add('TOTAL_BYTES_OVER_LIMIT', 'limits.maxTotalBytes', `素材总体积 ${info.totals.bytes}B 超过上限 ${limits.maxTotalBytes}B`, '先压单条（≤2MiB）再裁剪核心包；超预算先报告取舍，不偷偷降标');
    // preview / ledger 引用文件（若声明）
    for (const key of ['preview', 'ledger']) {
      if (!isNonEmptyString(files[key])) { if (key === 'ledger' && kit.route === 'video') warnings.push(issue('KIT_LEDGER_NOT_DECLARED', 'skin-kit.json#/files/ledger', '未声明 files.ledger（来源/次数台账文件）', '建议在 sources/ledger.json 放逐条来源记录并在 files.ledger 指向它')); continue; }
      const full = safe(files[key]);
      if (!full) { add('KIT_PATH_UNSAFE', `files/${files[key]}`, '路径越界/不安全'); continue; }
      const st = statFile(full);
      if (!st) { add('KIT_FILE_MISSING', `files/${files[key]}`, `文件不存在：${files[key]}`, `把 ${key} 放到皮肤目录的 ${files[key]}`); continue; }
      if (isPlaceholder(full)) add('PLACEHOLDER_ASSET', files[key], `${files[key]} 还是模板占位`, '换成真实预览/台账');
      if (key === 'ledger') { const lr = readJson(full); if (!lr.ok || !Array.isArray(asObject(lr.value) && lr.value.entries)) add('LEDGER_INVALID', files[key], 'ledger 必须是 JSON 对象且含 entries 数组', '按模板 sources/ledger.json 填每条素材的来源/次数/许可'); }
    }
  }
  const ok = issues.length === 0;
  return { ok, kitId: info.kitId, root, issues, warnings, info };
}

// ───────────────────────────── 打包（含手机清单） ─────────────────────────────

function buildMobilePlan(kit, graph, root, clips) {
  const form = kit.form; const entries = []; const cap = graph.capabilities && graph.capabilities[form] ? graph.capabilities[form] : null; const capPoses = cap ? cap.poses : graph.nodes.map((n) => n.id);
  const add = (entry) => entries.push(entry);
  for (const node of graph.nodes) {
    if (!capPoses.includes(node.id)) continue;
    const rel = anchorSrcOf(node.anchor); const full = resolveInside(root, rel); const st = statFile(full);
    if (st) add({ id: `anchor-${node.id}`, form, kind: 'image', file: `${form}/anchors/${path.posix.basename(rel)}`, mime: 'image/png', bytes: st.size, sha256: sha256File(full), role: 'anchor', poseId: node.id, label: node.label || node.id, source: rel });
  }
  for (const out of clips.loops) {
    if (out.bytes === undefined || !out.sha256) continue;
    const ext = /\.png$/i.test(out.file) ? 'png' : 'webm';
    add({ id: `loop-${out.id}`, form, kind: ext === 'png' ? 'image' : 'video', file: `${form}/loops/${out.id}.${ext}`, mime: ext === 'png' ? 'image/png' : 'video/webm', bytes: out.bytes, sha256: out.sha256, role: 'loop', loopId: out.id, durationMs: out.declaredMs, fps: out.fps, label: out.id, loop: true, source: out.file });
  }
  for (const out of clips.edges) {
    if (out.bytes === undefined || !out.sha256) continue;
    add({ id: `edge-${out.id}`, form, kind: 'video', file: `${form}/edges/${out.id}.webm`, mime: 'video/webm', bytes: out.bytes, sha256: out.sha256, role: 'edge', edgeId: out.id, durationMs: out.declaredMs, fps: out.fps, label: out.id, loop: false, source: out.file });
  }
  const version = petAssetVersionOf(entries);
  const safety = graph.safetyPose; const core = new Set();
  for (const e of entries) {
    if (e.role === 'anchor' && e.poseId === safety) core.add(e.id);
    if (e.role === 'edge') { const ed = graph.edges.find((x) => x.id === e.edgeId); if (ed && (ed.from === safety || ed.to === safety)) core.add(e.id); }
  }
  for (const c of clips.loops) { if (c.bytes === undefined) continue; const rec = graph.nodes.find((n) => n.loops.some((l) => l.id === c.id)); if (rec && rec.id === safety) core.add(`loop-${c.id}`); }
  return {
    schema: 1, kind: MOBILE_PLAN_KIND, packId: kit.id, packVersion: kit.version, form, render: 'motion-graph', graphRev: graph.rev, graphId: graph.id,
    version, generatedAt: new Date().toISOString(),
    entries: entries.map(({ source, ...rest }) => rest),
    core: entries.filter((e) => core.has(e.id)).map((e) => e.id),
    onDemand: entries.filter((e) => !core.has(e.id)).map((e) => e.id),
    poses: capPoses, routes: (cap && cap.routes) || [], safetyPose: safety,
    limits: { maxFileBytes: PET_ASSET_MAX_FILE_BYTES, maxTotalBytes: effectiveLimits(kit).maxTotalBytes },
    totalBytes: entries.reduce((n, e) => n + e.bytes, 0),
    note: 'P72-S3：手机清单/裁剪版本（同一 pack、同一内容版本 pet-v1-<hash>）；S7 接入手机运行时与缓存，本阶段不改手机协议/代码。',
  };
}

/**
 * 校验通过后打包到 outDir：复制 kit 引用文件 + 生成 mobile-manifest.json（核心预载/按需）+ pack-report.json。
 * 可选 dataHome：同时调用现有 scripts/build-mobile-pet-assets.mjs --check 校验现有帧包（不写它）。
 */
export async function packKit(kitDir, outDir, options = {}) {
  const root = path.resolve(kitDir); const out = path.resolve(String(outDir || ''));
  if (!outDir) return { ok: false, code: 'OUT_REQUIRED', error: '缺少 --out <输出目录>' };
  if (out === root) return { ok: false, code: 'OUT_IS_SOURCE', error: '输出目录不能等于皮肤源目录' };
  const inside = out.startsWith(root + path.sep);
  if (inside) return { ok: false, code: 'OUT_INSIDE_SOURCE', error: '输出目录不能放在皮肤源目录里面' };
  if (fs.existsSync(out)) { const existing = fs.readdirSync(out); if (existing.length && options.force !== true) return { ok: false, code: 'OUT_NOT_EMPTY', error: `输出目录非空：${out}（加 --force 覆盖写入，不会删除无关文件）` }; }
  const check = await checkKit(kitDir, options);
  if (!check.ok) return { ok: false, code: 'KIT_CHECK_FAILED', error: `皮肤校验未通过（${check.issues.length} 项），未写出任何文件`, issues: check.issues, warnings: check.warnings, check };
  const kit = JSON.parse(fs.readFileSync(path.join(root, 'skin-kit.json'), 'utf8'));
  const graph = motionGraph.normalizeGraph(JSON.parse(fs.readFileSync(resolveInside(root, kit.files.graph || 'motion-graph.json'), 'utf8')));
  // 复制白名单：清单/skin/graph + 所有被图引用的锚点/循环/边 + preview/ledger + sources/ + LICENSE*/SOURCES*/README*
  const copy = new Set();
  const addRel = (rel) => { if (isNonEmptyString(rel) && resolveInside(root, rel)) copy.add(rel); };
  addRel('skin-kit.json'); addRel(kit.files.skin); addRel(kit.files.graph); addRel(kit.files.preview); addRel(kit.files.ledger);
  for (const node of graph.nodes) addRel(anchorSrcOf(node.anchor));
  for (const out2 of check.info.loops) addRel(out2.file); for (const out2 of check.info.edges) addRel(out2.file);
  const payload = [];
  for (const rel of [...copy].sort()) { const full = resolveInside(root, rel); const st = statFile(full); if (!st) continue; payload.push({ rel, data: fs.readFileSync(full), bytes: st.size, sha256: sha256File(full) }); }
  const payloadRels = new Set(payload.map((p) => p.rel));
  for (const name of fs.readdirSync(root)) {
    if (['skin-kit.json', 'pack-report.json', 'mobile-manifest.json', 'README.md'].includes(name)) continue;
    if (/^(LICENSE|SOURCES|NOTICE)/i.test(name)) { const f = path.join(root, name); if (statFile(f) && !payloadRels.has(name)) { payload.push({ rel: name, data: fs.readFileSync(f), bytes: statFile(f).size, sha256: sha256File(f) }); payloadRels.add(name); } }
  }
  const sourcesDir = path.join(root, 'sources');
  if (fs.existsSync(sourcesDir) && fs.statSync(sourcesDir).isDirectory()) for (const name of fs.readdirSync(sourcesDir)) { const f = path.join(sourcesDir, name); const rel = `sources/${name}`; if (statFile(f) && !payloadRels.has(rel)) { payload.push({ rel, data: fs.readFileSync(f), bytes: statFile(f).size, sha256: sha256File(f) }); payloadRels.add(rel); } }
  const mobile = buildMobilePlan(kit, graph, root, check.info);
  const legacy = { requested: false };
  if (isNonEmptyString(options.dataHome)) {
    legacy.requested = true;
    const script = path.join(REPO_ROOT, 'scripts', 'build-mobile-pet-assets.mjs');
    const r = spawnSync(process.execPath, [script, '--data-home', String(options.dataHome), '--check', '--json'], { encoding: 'utf8', timeout: 120000, windowsHide: true });
    legacy.exitCode = r.status; try { legacy.result = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { legacy.result = { ok: false, error: String(r.stderr || '').slice(0, 300) }; }
    if (r.status !== 0 || !legacy.result || legacy.result.ok !== true) return { ok: false, code: 'MOBILE_LEGACY_CHECK_FAILED', error: `现有手机帧包与源不一致（build-mobile-pet-assets.mjs --check 退出 ${r.status}）`, legacy, issues: check.issues };
  }
  fs.mkdirSync(out, { recursive: true });
  const writeOne = (rel, data) => { const dest = resolveInside(out, rel); if (!dest) throw new Error(`输出路径越界：${rel}`); fs.mkdirSync(path.dirname(dest), { recursive: true }); const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`; fs.writeFileSync(tmp, data); fs.renameSync(tmp, dest); };
  for (const p of payload) writeOne(p.rel, p.data);
  writeOne('mobile-manifest.json', Buffer.from(`${JSON.stringify(mobile, null, 2)}\n`, 'utf8'));
  const report = { schema: 1, kind: 'genzai.pet-skin-pack-report', packId: kit.id, packVersion: kit.version, form: kit.form, route: kit.route, graphRev: graph.rev, generatedAt: new Date().toISOString(), mobileVersion: mobile.version, mobileEntries: mobile.entries.length, mobileTotalBytes: mobile.totalBytes, coreCount: mobile.core.length, files: payload.map((p) => ({ file: p.rel, bytes: p.bytes, sha256: p.sha256 })), warnings: check.warnings, mobileLegacy: legacy };
  writeOne('pack-report.json', Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8'));
  return { ok: true, out, packId: kit.id, version: kit.version, graphRev: graph.rev, mobileVersion: mobile.version, entries: mobile.entries.length, core: mobile.core.length, totalBytes: mobile.totalBytes, files: payload.length + 2, warnings: check.warnings, mobileLegacy: legacy };
}

/** 从模板新建皮肤目录（不覆盖已存在目录）。 */
export function initKit(destDir, options = {}) {
  const dest = path.resolve(String(destDir || ''));
  if (!destDir) return { ok: false, code: 'INIT_DEST_REQUIRED', error: '缺少新目录路径' };
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) return { ok: false, code: 'INIT_DEST_NOT_EMPTY', error: `目标目录已存在且非空：${dest}` };
  const id = String(options.id || 'my-skin'); const name = String(options.name || '我的新皮肤'); const form = String(options.form || 'flash');
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) return { ok: false, code: 'INIT_BAD_ID', error: 'id 必须小写字母开头，1–32 位小写字母/数字/连字符' };
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(form)) return { ok: false, code: 'INIT_BAD_FORM', error: 'form 只能是形态 id（小写字母/数字/连字符，≤16）' };
  if (!fs.existsSync(TEMPLATE_DIR)) return { ok: false, code: 'TEMPLATE_MISSING', error: `模板目录不存在：${TEMPLATE_DIR}` };
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(TEMPLATE_DIR, dest, { recursive: true, force: false, errorOnExist: false });
  const edit = (rel, fn) => { const f = path.join(dest, rel); if (!fs.existsSync(f)) return; const j = JSON.parse(fs.readFileSync(f, 'utf8')); fn(j); fs.writeFileSync(f, `${JSON.stringify(j, null, 2)}\n`, 'utf8'); };
  edit('skin-kit.json', (j) => { j.id = id; j.name = name; j.form = form; });
  edit('skin.json', (j) => { j.id = id; j.name = name; j.form = form; });
  edit('motion-graph.json', (j) => { j.id = `${id}-graph`; });
  return { ok: true, dest, id, form, template: TEMPLATE_DIR, next: ['备齐 anchors/ loops/ edges/ 素材（替换文本占位文件）', '填 skin-kit.json 的 license / sources / status=ready 与 sources/ledger.json', 'node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <目录>'] };
}

export function describeIssue(e) { return `${e.code} @ ${e.path}: ${e.message}${e.hint ? `\n    → ${e.hint}` : ''}`; }

// ───────────────────────────── CLI ─────────────────────────────
const HELP = [
  '用法：',
  '  node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <新目录> [--id <id>] [--name <名称>] [--form flash]',
  '  node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <皮肤目录> [--json] [--skip-media]',
  '  node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs pack <皮肤目录> --out <输出目录> [--force] [--json] [--data-home <数据根>]',
  '校验：清单/许可/来源/文件存在与哈希 · S1 动作图（能力/循环/有向边/锚点/路线） · 锚点 PNG 透明通道 · 视频解码/编码/尺寸/帧率/时长/透明通道 · 内部透明洞/边缘溢色 · 首尾帧≈锚点 · 体积。',
  '退出码：0 通过 / 1 校验不通过（逐条 CODE @ path + 可执行提示） / 2 用法或环境错误。',
].join('\n');

function parseCli(argv) {
  const args = { _: [], json: false, force: false, skipMedia: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true; else if (a === '--force') args.force = true; else if (a === '--skip-media') args.skipMedia = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (['--out', '--id', '--name', '--form', '--data-home'].includes(a)) { args[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(argv[i + 1] ?? ''); i += 1; }
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else args._.push(a);
  }
  return args;
}

function printIssues(list, stream = console.error) { for (const e of list) stream(`❌ ${describeIssue(e)}`); }

async function main() {
  let args;
  try { args = parseCli(process.argv.slice(2)); } catch (e) { console.error(`❌ ${e.message}\n${HELP}`); process.exit(2); }
  const cmd = args._[0];
  if (args.help || !cmd) { console.log(HELP); process.exit(args.help ? 0 : 2); }
  if (cmd === 'init') {
    const r = initKit(args._[1], { id: args.id, name: args.name, form: args.form });
    if (args.json) console.log(JSON.stringify(r)); else if (!r.ok) console.error(`❌ ${r.code}: ${r.error}`); else console.log(`✅ 已从模板创建：${r.dest}\n` + r.next.map((s, i) => `   ${i + 1}. ${s}`).join('\n'));
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'check') {
    const dir = args._[1]; if (!dir) { console.error(HELP); process.exit(2); }
    const r = await checkKit(dir, { skipMedia: args.skipMedia });
    if (args.json) console.log(JSON.stringify({ ok: r.ok, kitId: r.kitId, issues: r.issues, warnings: r.warnings, info: r.info }, null, 1));
    else {
      for (const w of r.warnings) console.log(`⚠️  ${describeIssue(w)}`);
      if (!r.ok) { printIssues(r.issues); console.error(`\n❌ ${path.basename(r.root)} 校验失败：${r.issues.length} 项问题（${r.issues.filter((x) => /MISSING|PLACEHOLDER/.test(x.code)).length} 项是缺文件/占位）`); }
      else { const s = r.info; console.log(`✅ 皮肤校验通过：${r.kitId}（${s.form}/${s.route}）· 锚点 ${Object.keys(s.anchors).length} · 循环 ${s.loops.length} · 过渡 ${s.edges.length} · 解码帧 ${s.framesDecoded} · 总体积 ${(s.totals.bytes / 1024).toFixed(1)}KB` + (s.graph ? ` · 图 ${s.graph.id}@${s.graph.rev}（${s.graph.poses} 姿势/${s.graph.edges} 边/${s.graph.routes} 路线）` : '')); }
    }
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'pack') {
    const dir = args._[1]; if (!dir || !args.out) { console.error(HELP); process.exit(2); }
    const r = await packKit(dir, args.out, { force: args.force, js: args.json, dataHome: args.dataHome });
    if (args.json) console.log(JSON.stringify(r.ok ? r : { ok: false, code: r.code, error: r.error, issues: r.issues || [], legacy: r.legacy }, null, 1));
    else if (!r.ok) { if (r.issues) printIssues(r.issues); console.error(`\n❌ 打包失败：${r.code} ${r.error || ''}`); } else console.log(`✅ 已打包：${r.out}\n   ${r.packId}@${r.version}（图 ${r.graphRev}）· 手机清单版本 ${r.mobileVersion} · 条目 ${r.entries}（核心预载 ${r.core}）· 总体积 ${(r.totalBytes / 1024).toFixed(1)}KB · 写入 ${r.files} 个文件` + (r.mobileLegacy && r.mobileLegacy.requested ? `\n   现有手机帧包 --check：exit ${r.mobileLegacy.exitCode}` : '') + `\n   下一步：归档/安装运行包；手机侧由 S7 消费 mobile-manifest.json；回滚保留旧 pack 目录`);
    process.exit(r.ok ? 0 : 1);
  }
  console.error(`❌ 未知命令：${cmd}\n${HELP}`); process.exit(2);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error(`❌ skin-kit 执行失败：${e && (e.stack || e)}`); process.exit(2); });
