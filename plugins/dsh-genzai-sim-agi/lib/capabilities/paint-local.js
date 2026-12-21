/**
 * @file lib/capabilities/paint-local.js
 * @role P76-S6 R17 本地 ComfyUI/画画适配器辅助（纯逻辑+文件）：参数收窄、错误映射、参考图解析、产物→统一 MediaRef。
 * @exports PAINT_LOCAL_ADAPTER_ID, PAINT_IMAGE_MODEL_ID, PAINT_VIDEO_MODEL_ID, LOCAL_PAINT_MODES,
 *          capPaintError, mapPaintErrorToCapability, validateLocalImageParams, validateLocalVideoParams,
 *          resolveLocalReferences, persistPaintFiles, probePaintHealth
 * @note 真正出图/出视频仍然只经既有 createPaintService().generate（单队列/GPU 租约/降档重试/旧作品库不动）。
 *       本模块不发任何网络请求；健康探测只用既有 gateway.health（只读 /health）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolvePaintInput, PAINT_IMAGE_EXTENSIONS } from './paint-media.js';
import { storeArtifact, domainError } from './audio-media.js';
import { normalizePaintConfig } from '../../../../src/paint-config.js';

export const PAINT_LOCAL_ADAPTER_ID = 'local.comfyui.paint';
export const PAINT_IMAGE_MODEL_ID = 'paint-image-auto';
export const PAINT_VIDEO_MODEL_ID = 'paint-video-auto';
export const LOCAL_PAINT_MODES = Object.freeze({ image: Object.freeze(['default']), video: Object.freeze(['t2v', 'i2v']) });
const LOCAL_VIDEO_MIN_SEC = 2;
const LOCAL_VIDEO_MAX_SEC = 5;

/** 带 __capability 标记的受控错误（service 的 outcomeFromControl 只认这个标记与已知 code）。 */
export function capPaintError(code, message, hint = '', extra = {}) {
  const e = new Error(String(message || code).slice(0, 240));
  e.__capability = true;
  e.code = code;
  if (hint) e.hint = String(hint).slice(0, 240);
  Object.assign(e, extra);
  return e;
}

const PAINT_CODE_MAP = Object.freeze({
  PAINT_BUSY: ['CAPABILITY_RATE_LIMITED', '本地画画同一命令还在跑，或队列已满', '等前面的任务跑完再试', true],
  PAINT_QUEUE_FULL: ['CAPABILITY_RATE_LIMITED', '本地画画排队满了', '等前面的任务跑完再试', true],
  PAINT_GPU_BUSY: ['CAPABILITY_RATE_LIMITED', '显存被别的本地任务占着', '等占显存的任务跑完再试（租约不会抢占正在跑的任务）', true],
  PAINT_SERVICE_DOWN: ['CAPABILITY_UNAVAILABLE', '无界工作台/ComfyUI 没在跑', '到画画页点「启动服务」或手动打开无界工作台后再试', true],
  PAINT_COMFY_DOWN: ['CAPABILITY_UNAVAILABLE', '画画网关在，但 ComfyUI 没起来', '启动 ComfyUI 或到画画页查看服务状态后再试', true],
  PAINT_GATEWAY_DOWN: ['CAPABILITY_UNAVAILABLE', '连不上本机画画网关', '确认无界工作台/画画网关在运行后再试', true],
  PAINT_GATEWAY_HTTP: ['CAPABILITY_PROVIDER_ERROR', '本地画画网关返回错误', '到画画页看工作流/模型状态；缺模型/节点先补装', false],
  PAINT_TIMEOUT: ['CAPABILITY_TIMEOUT', '本地画画超时', '稍后用 status 查任务/队列；或降低分辨率后重试', true],
  PAINT_VIDEO_TIMEOUT: ['CAPABILITY_TIMEOUT', '本地视频生成超时', '可换更短时长/更小分辨率后再试；先看画画页队列', true],
  PAINT_OOM: ['CAPABILITY_PROVIDER_ERROR', '显存不够，本地出图/出片失败', '降分辨率/时长后重试，或先等占显存的任务结束', true],
  PAINT_NO_WORKFLOW: ['CAPABILITY_UNAVAILABLE', '没有当前可用的本地画画工作流', '到画画页看可用工作流；缺模型/节点时到无界工作台资源中心装', false],
  PAINT_MISSING_MODEL: ['CAPABILITY_UNAVAILABLE', '缺模型，工作流出不来', '到无界工作台资源中心装模型并重启 ComfyUI 后重试', false],
  PAINT_MISSING_NODE: ['CAPABILITY_UNAVAILABLE', '缺自定义节点，工作流出不来', '到无界工作台资源中心装缺失节点并重启 ComfyUI 后重试', false],
  PAINT_VIDEO_DISABLED: ['CAPABILITY_ADAPTER_DISABLED', '画画里的视频功能关着', '请主人到画画页设置里打开「视频」', false],
  PAINT_MUSIC_DISABLED: ['CAPABILITY_ADAPTER_DISABLED', '画画里的音乐功能关着', '音乐生成归发声（song），请主人到对应设置启用', false],
  PAINT_START_TIMEOUT: ['CAPABILITY_UNAVAILABLE', '无界工作台启动超时', '到无界工作台看日志；或手动打开后在画画页刷新状态', true],
  PAINT_LAUNCHER_MISSING: ['CAPABILITY_UNAVAILABLE', '找不到无界工作台启动器', '到画画页核对启动器目录，或手动打开无界工作台', false],
  PAINT_SERVICE_STARTING: ['CAPABILITY_RATE_LIMITED', '无界工作台刚在启动', '等一分钟再试，或在画画页看状态', true],
  PAINT_DISPOSED: ['CAPABILITY_UNAVAILABLE', '画画服务已停止', '重启 DSH 后再试（旧作品文件不受影响）', false],
  PAINT_CANCELLED: ['CAPABILITY_CANCELLED', '任务已取消', '还没开始跑就被取消，不会留下产物', false],
  PAINT_PROMPT: ['CAPABILITY_INVALID_ARGS', '提示词不能为空', '写清楚要画什么', false],
  PAINT_KIND_UNKNOWN: ['CAPABILITY_INVALID_ARGS', '不支持的画画类型', '可用：image（文生图/改图）、video（t2v/i2v）', false],
  PAINT_REFERENCE_REQUIRED: ['CAPABILITY_INVALID_ARGS', '缺少参考图/首帧图', '给 params.referenceImages 或 params.firstFrame', false],
  PAINT_TOO_MANY_IMAGES: ['CAPABILITY_INVALID_ARGS', '参考图数量超过现行画画配置上限', '少放几张参考图', false],
  PAINT_REFERENCE_NOT_FOUND: ['CAPABILITY_MEDIA_INVALID', '参考图不存在或不可读', '换受控 mediaRef 或本地媒体根内的文件', false],
  PAINT_REFERENCE_OUTSIDE: ['CAPABILITY_MEDIA_INVALID', '参考图不在受控媒体根内', '先从受控引用/媒体根取图', false],
  PAINT_BAD_OUTPUT: ['CAPABILITY_PROVIDER_ERROR', '本地画画产物无效或无法落盘', '看画画页/网关日志；稍后重试', false],
  PAINT_GENERATION_FAILED: ['CAPABILITY_PROVIDER_ERROR', '本地画画失败（已脱敏）', '看画画页任务状态与网关日志；稍后重试', false],
  PAINT_VIDEO_FAILED: ['CAPABILITY_PROVIDER_ERROR', '本地视频生成失败', '看画画页任务状态/ComfyUI 日志；显存不够就换短一点/小一点', false],
});

/** 既有 paint 错误（paintError 产生）→ 统一能力错误（带 __capability/code/hint/retryable）。 */
export function mapPaintErrorToCapability(error) {
  if (error && error.__capability === true) return error;
  const code = String(error?.code || '');
  const raw = String(error?.message ?? error ?? '').slice(0, 200);
  const hit = PAINT_CODE_MAP[code];
  if (hit) {
    const [capCode, message, hint, retryable] = hit;
    const extra = { retryable, details: { localCode: code } };
    if (code === 'PAINT_GPU_BUSY' && error?.holder) extra.details = { ...extra.details, holderKind: String(error.holder.kind || '').slice(0, 40) };
    if (code === 'PAINT_QUEUE_FULL' || code === 'PAINT_BUSY') { if (Number(error?.retryAfterMs) > 0) extra.retryAfterMs = Number(error.retryAfterMs); }
    return capPaintError(capCode, message, hint, extra);
  }
  if (/^PAINT_STYLE/.test(code)) return capPaintError('CAPABILITY_INVALID_ARGS', raw || '不支持的 style', '省略 style 或使用画画页列出的风格名', { details: { localCode: code } });
  if (code === 'PAINT_MASK_REQUIRED' || code === 'PAINT_BAD_MASK' || code === 'PAINT_OUTPAINT' || code === 'PAINT_ANGLE') return capPaintError('CAPABILITY_INVALID_ARGS', raw || '参数不合法', '按画画参数说明修正', { details: { localCode: code } });
  return capPaintError('CAPABILITY_PROVIDER_ERROR', `本地画画失败${raw ? `（${raw}）` : ''}`, '看画画页任务状态；稍后重试或换本地/其他适配器', { retryable: false, details: { localCode: code || 'PAINT_FAILED' } });
}

function plainConfig(getConfig) {
  try { return normalizePaintConfig(getConfig?.() ?? {}); } catch { return normalizePaintConfig({}); }
}

/** 本地图片：按现有 paint 能力收窄（不支持 quality；referenceImages → 改图；n ≤ 4；style 由既有 applyPaintStyle 校验）。 */
export function validateLocalImageParams(params = {}, config) {
  if (params.quality !== undefined) {
    throw capPaintError('CAPABILITY_INVALID_ARGS', '本地 ComfyUI 画画不支持 quality 参数（现有 paint 网关无此入参）', '省略 quality；可改用 size/n/seed/style/referenceImages');
  }
  const n = params.n === undefined ? 1 : params.n;
  if (!Number.isInteger(n) || n < 1 || n > 4) throw capPaintError('CAPABILITY_INVALID_ARGS', 'n 必须是 1–4 的整数（本机画画一次最多 4 张）', '把 n 改到 1–4');
  const refs = Array.isArray(params.referenceImages) ? params.referenceImages : [];
  const maxRefs = Math.max(1, Number(config?.maxReferenceImages) || 4);
  if (refs.length > maxRefs) throw capPaintError('CAPABILITY_INVALID_ARGS', `参考图最多 ${maxRefs} 张（现行画画配置上限）`, '少放几张参考图');
  return { kind: refs.length ? 'edit' : 'image', n, refs };
}

/** 本地视频：只 t2v/i2v；不支持 generateAudio=true / aspectRatio / lastFrame / referenceImages / shot / from / characters。 */
export function validateLocalVideoParams(params = {}, config, mode = 't2v') {
  if (!LOCAL_PAINT_MODES.video.includes(mode)) throw capPaintError('CAPABILITY_MODE_UNSUPPORTED', `本地 ComfyUI 画画不支持视频模式 ${String(mode)}`, '本地只支持 t2v（文生视频，自动生首帧）与 i2v（给 firstFrame）', { details: { supported: [...LOCAL_PAINT_MODES.video] } });
  if (params.generateAudio === true) throw capPaintError('CAPABILITY_INVALID_ARGS', '本地画画视频不生成音频（generateAudio=true 不支持）', '省略 generateAudio 或传 false');
  for (const field of ['lastFrame', 'referenceImages', 'shot', 'from', 'characters', 'aspectRatio']) {
    if (params[field] !== undefined) throw capPaintError('CAPABILITY_INVALID_ARGS', `本地 ComfyUI 画画视频不支持 params.${field}`, '本地只支持 prompt/mode/firstFrame/durationSec/resolution（WxH）');
  }
  if (mode === 't2v' && params.firstFrame !== undefined) throw capPaintError('CAPABILITY_INVALID_ARGS', 'mode=t2v 不能带 firstFrame；要给首帧请用 mode=i2v', '改 mode=i2v，或删掉 firstFrame');
  if (mode === 'i2v' && params.firstFrame === undefined) throw capPaintError('CAPABILITY_INVALID_ARGS', 'mode=i2v 需要 params.firstFrame（首帧图）', '给 params.firstFrame（mediaRef/path）');
  let size = '';
  if (params.resolution !== undefined) {
    if (typeof params.resolution !== 'string' || !/^\d{2,5}x\d{2,5}$/.test(params.resolution)) throw capPaintError('CAPABILITY_INVALID_ARGS', '本地视频的 resolution 必须是「宽x高」像素，如 640x360', '省略 resolution（按现行画画配置），或传 宽x高 像素');
    size = params.resolution;
  }
  let seconds;
  if (params.durationSec !== undefined) {
    const v = params.durationSec;
    if (!Number.isInteger(v) || v < LOCAL_VIDEO_MIN_SEC || v > LOCAL_VIDEO_MAX_SEC) throw capPaintError('CAPABILITY_INVALID_ARGS', `本地视频时长必须是 ${LOCAL_VIDEO_MIN_SEC}–${LOCAL_VIDEO_MAX_SEC} 秒的整数`, '把 durationSec 改到 2–5');
    const cap = Math.max(LOCAL_VIDEO_MIN_SEC, Math.min(LOCAL_VIDEO_MAX_SEC, Number(config?.videoMaxSeconds) || 3));
    if (v > cap) throw capPaintError('CAPABILITY_INVALID_ARGS', `现行本地画画配置的视频时长上限是 ${cap} 秒（收到 ${v} 秒）`, '缩短 durationSec，或请主人到画画页调高视频时长上限');
    seconds = v;
  }
  if (config && config.videoEnabled === false) throw capPaintError('CAPABILITY_ADAPTER_DISABLED', '画画里的视频功能关着', '请主人到画画页设置里打开「视频」');
  return { seconds, size };
}

/** MediaInput[] → 本地参考图（受控根/统一媒体索引；不跟随越界符号链接）。 */
export function resolveLocalReferences({ inputs = [], dataHome, workspaceRoot } = {}) {
  const out = [];
  for (let i = 0; i < inputs.length; i += 1) {
    const r = resolvePaintInput({ input: inputs[i], dataHome, workspaceRoot });
    if (!r.ok) {
      const err = r.error && typeof r.error === 'object' ? r.error : domainError('CAPABILITY_MEDIA_INVALID', '参考图不合法');
      throw capPaintError(err.code || 'CAPABILITY_MEDIA_INVALID', `referenceImages[${i}]：${err.message || '媒体输入不合法'}`, err.hint || '换受控引用或本地媒体根内文件', { details: { field: `params.referenceImages[${i}]` } });
    }
    if (!PAINT_IMAGE_EXTENSIONS.includes(r.ext)) throw capPaintError('CAPABILITY_MEDIA_INVALID', `referenceImages[${i}]：本地画画只接受图片（收到 ${r.ext || '无扩展名'}）`, '换 png/jpg/webp 图片');
    let buffer; try { buffer = fs.readFileSync(r.absPath); } catch { throw capPaintError('CAPABILITY_MEDIA_INVALID', `referenceImages[${i}]：文件不可读`, '换受控引用或本地媒体根内文件'); }
    out.push({ buffer, filename: path.basename(r.absPath), path: r.absPath });
  }
  return out;
}

/**
 * 把既有 paint 服务落盘的成片（旧作品库原文件保持不动）复制进统一能力产物目录并登记 MediaRef。
 * @returns {Array<object>} MediaRef[]
 */
export function persistPaintFiles({ files = [], adapterId = PAINT_LOCAL_ADAPTER_ID, model = '', taskId = '', dataHome, workspaceRoot, now = Date.now, kind = 'image', source = '' } = {}) {
  const out = [];
  for (const file of files) {
    const src = String(file?.path || '');
    if (!src) continue;
    let st; try { st = fs.statSync(src); } catch { continue; }
    if (!st.isFile() || st.size <= 0) continue;
    const ext = path.extname(src).toLowerCase();
    const mediaKind = kind === 'video' ? 'video' : 'image';
    const mime = String(file?.mime || '') || (mediaKind === 'video' ? 'video/mp4' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'));
    const ref = storeArtifact({
      dataHome, workspaceRoot, srcPath: src, kind: mediaKind, mime, ext: /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : (mediaKind === 'video' ? '.mp4' : '.png'),
      width: Number(file?.width) || undefined, height: Number(file?.height) || undefined, durationMs: Number(file?.durationMs) || undefined,
      provenance: { adapter: adapterId, model: String(model || ''), taskId: String(taskId || '') },
      prefix: mediaKind === 'video' ? 'paint-video' : 'paint-image', now: () => (typeof now === 'function' ? now() : Date.now()),
      source: String(source || adapterId), originTaskId: String(file?.originTaskId || taskId || ''),
    });
    out.push(ref);
  }
  return out;
}

/**
 * 只读健康探测（不启动服务、不发收费请求）：配置 enabled=false → unconfigured；
 * 网关 /health 不通 → unavailable；网关在但 ComfyUI 不在 → unavailable；都在 → ready。
 */
export async function probePaintHealth({ getConfig, getGateway, gatewayUrl, now = Date.now } = {}) {
  let config;
  try { config = normalizePaintConfig(getConfig?.() ?? {}); } catch { config = normalizePaintConfig({}); }
  if (config.enabled !== true) {
    return { state: 'unconfigured', reasons: [{ code: 'PAINT_DISABLED', hint: '主人配置里画画子系统未启用（subsystems.paint.enabled≠true）；未启用不会启动服务或出图' }] };
  }
  let gw = null;
  try { gw = typeof getGateway === 'function' ? getGateway() : null; } catch { gw = null; }
  const health = gw && typeof gw.health === 'function' ? gw : null;
  if (!health) return { state: 'unavailable', reasons: [{ code: 'PAINT_GATEWAY_MISSING', hint: '画画网关客户端未装配，无法检查本机 ComfyUI/网关' }] };
  const url = String(gatewayUrl || config.gatewayUrl || '');
  let h = null;
  try { h = await gw.health(url, { timeoutMs: 1500 }); } catch { h = null; }
  if (!h || h.ok !== true) {
    return { state: 'unavailable', reasons: [{ code: 'PAINT_GATEWAY_UNREACHABLE', hint: `本机画画网关不可达（${url}）；未启动时不会自动拉起——到画画页手动启动无界工作台/ComfyUI 后再试` }] };
  }
  if (!(h.comfy && h.comfy.ok === true)) {
    return { state: 'unavailable', reasons: [{ code: 'PAINT_COMFY_UNREACHABLE', hint: '画画网关在，但 ComfyUI 未就绪（8188 未连通）；请主人手动启动 ComfyUI 后再试' }] };
  }
  return { state: 'ready', reasons: [] };
}
