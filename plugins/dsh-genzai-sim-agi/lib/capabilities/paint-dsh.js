/**
 * @file lib/capabilities/paint-dsh.js
 * @role P76-S6 R18/R19 DSH 宿主工具桥（dsh.video.minimax → dsh-video-forge 的 video_generate / video_status）纯逻辑。
 * @exports DSH_VIDEO_ADAPTER_ID, DSH_VIDEO_MODELS, DSH_H3_DEFAULT_RESOLUTION, normalizeDshToolResult,
 *          buildDshVideoGenerateArgs, extractDshArtifactPath, classifyDshFailureMessage, sanitizeDshMessage,
 *          dshVideoEstimate, dshVideoSettle, makeDshCallId
 * @note 只在宿主 ctx.get('tools').execute({calls:[ToolCallBlock], signal}) 的公开边界内调用注册工具；
 *       不直接读 MINIMAX_API_KEY（由 DSH video-forge 自己在提交前经 DSH 凭据服务解析），不在代码里点界面。
 *       实机（GENZAI 插件宿主 → DSH 工具管线）尚未实测：DSH 运行中进程不重启无法注入新 hook；S10 维护窗口复核。
 */
import { domainError } from './audio-media.js';

export const DSH_VIDEO_ADAPTER_ID = 'dsh.video.minimax';
export const DSH_VIDEO_MODELS = Object.freeze({
  'MiniMax-H3': Object.freeze({ durations: Object.freeze([4, 15]), resolutions: Object.freeze(['768P', '2K']), maxEstimateSeconds: 15 }),
  'MiniMax-H3-Max': Object.freeze({ durations: Object.freeze([5, 15]), resolutions: Object.freeze(['480P', '768P']), maxEstimateSeconds: 15 }),
});

/** 规范化分辨率拼写（模型枚举用大写；估价规则按规范化后的 params 匹配）。 */
export function normalizeDshResolution(raw, model) {
  if (raw === undefined || raw === null || raw === '') return '';
  const up = String(raw).trim().toUpperCase();
  const spec = DSH_VIDEO_MODELS[String(model || '')];
  if (!spec || !spec.resolutions.includes(up)) return '';
  return up;
}

/**
 * 解析 ctx.tools.execute 的返回：{results:[{callId,result:{isError,value?,content,error?}}]}。
 * @returns {{ok:true, value:any}|{ok:false, message:string, code:string, name:string}}
 */
export function normalizeDshToolResult(batch, callId) {
  const list = Array.isArray(batch?.results) ? batch.results : [];
  const hit = (callId && list.find((r) => r && r.callId === callId)) || list[0] || null;
  if (!hit || !hit.result || typeof hit.result !== 'object') return { ok: false, message: 'DSH 工具调用没有返回结果', code: 'TOOL_NO_RESULT', name: 'ToolNoResult' };
  const result = hit.result;
  if (result.isError === true) {
    const info = result.error && typeof result.error === 'object' ? result.error : {};
    const errInfo = info.info && typeof info.info === 'object' ? info.info : {};
    const textPart = Array.isArray(result.content) ? result.content.find((b) => b && b.type === 'text' && typeof b.text === 'string') : null;
    const message = String(info.message || errInfo.message || textPart?.text || 'DSH 工具调用失败');
    return { ok: false, message, code: String(errInfo.code || errInfo.name || 'DSH_TOOL_ERROR'), name: String(errInfo.name || '') };
  }
  if (!('value' in result) || result.value === undefined || result.value === null) return { ok: false, message: 'DSH 工具返回缺少结构化值', code: 'TOOL_NO_VALUE', name: 'ToolNoValue' };
  return { ok: true, value: result.value };
}

/** 生成 safe callId（capability taskId 已是 cap_xxx；DSH 只要求字符串）。 */
export function makeDshCallId(taskId, suffix = '') {
  const base = String(taskId || 'genzai').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'genzai';
  return `genzai-p76-${base}${suffix ? `-${String(suffix).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16)}` : ''}`;
}

/**
 * 统一 video params → video_forge.video_generate 的入参（蛇形字段；只带已给的值；不带任何密钥）。
 * @param {{params:object, model:string, firstFramePath?:string, lastFramePath?:string, referencePaths?:string[]}} input
 */
export function buildDshVideoGenerateArgs({ params = {}, model = '', mode = '', firstFramePath = '', lastFramePath = '', referencePaths = [] } = {}) {
  const args = { prompt: String(params.prompt ?? ''), provider: 'minimax', model: String(model || '') };
  args.mode = String(mode || params.mode || 't2v');
  if (firstFramePath) args.first_frame = String(firstFramePath);
  if (lastFramePath) args.last_frame = String(lastFramePath);
  if (Array.isArray(referencePaths) && referencePaths.length) args.reference_images = referencePaths.map(String);
  if (params.durationSec !== undefined) args.duration_seconds = Number(params.durationSec);
  if (params.resolution !== undefined) args.resolution = normalizeDshResolution(params.resolution, model) || String(params.resolution);
  if (params.aspectRatio !== undefined) args.aspect_ratio = String(params.aspectRatio);
  if (params.shot !== undefined) args.shot = String(params.shot);
  if (params.from !== undefined) args.from = String(params.from);
  if (Array.isArray(params.characters) && params.characters.length) args.characters = params.characters.map(String);
  // generateAudio 不会出现在这里：H3 两模型 generateAudio=false（传 true 在路由期已被模型 params enum 拒）。
  return args;
}

/**
 * video_status 的 location 文本 → 实际落盘路径。
 * 无会话调用的产物保留在 DSH_HOME 的 dsh-video-forge/outputs 下，video-forge 描述为 "<abs path> (kept outside the workspace: <reason>)"；
 * 工作区交付的是 "<relativePath> in the workspace"（无会话调用不会出现）。解析不出绝对路径就返回空串，绝不猜路径。
 */
export function extractDshArtifactPath(location) {
  const s = String(location ?? '').trim();
  if (!s) return '';
  const m = /^(.*?\.(?:mp4|mov|webm|mkv|m4v))(?:\s+\(kept outside the workspace:[\s\S]*\))?$/i.exec(s);
  if (!m) return '';
  const candidate = m[1].trim();
  return /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('/') ? candidate : '';
}

/** DSH 工具失败信息分类：pre_submit（可证未提交未计费）还是 uncertain（可能已到供应商）。保守优先 uncertain。 */
export function classifyDshFailureMessage(message, code = '', name = '') {
  const msg = String(message || '');
  const c = String(code || '').toUpperCase();
  const n = String(name || '');
  if (/nothing was (submitted|charged)|nothing has been charged|not submitted/i.test(msg)) return 'pre_submit';
  if (['APPROVAL_UNAVAILABLE', 'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'UNKNOWN_TOOL', 'TOOL_ABORTED_BEFORE_DISPATCH', 'INVALID_TOOL_INPUT'].includes(c)) return 'pre_submit';
  if (/ToolNotFoundError|ApprovalError|ToolInputError/i.test(n)) return 'pre_submit';
  return 'uncertain';
}

/** 对 DSH 原始错误信息脱敏：只留一行、截断、去掉疑似密钥样式；绝不回传 Authorization/头/堆栈。 */
export function sanitizeDshMessage(message) {
  let s = String(message ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/gi, 'sk-***');
  s = s.replace(/\b(sk|ak|key|token|secret)[-_A-Za-z0-9]*\s*[:=]\s*[^\s,;]+/gi, '$1=***');
  s = s.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '***');
  return s.slice(0, 200);
}

/**
 * 付费视频估价（上界）：按实际匹配到的价目规则（route.pricing.unitPriceMicros 元/秒×1e6）与最坏时长估。
 * 未指定时长按模型最大允许时长（15 秒）估；未指定分辨率时路由匹配到该模型的兜底规则（最高档价）。
 * @returns {{ok:true, quantity:number, unit:'second', estimateMicros:number}|{ok:false, code:string}}
 */
export function dshVideoEstimate({ model, params = {}, pricingRule = null } = {}) {
  const spec = DSH_VIDEO_MODELS[String(model || '')];
  const rate = Number(pricingRule && pricingRule.unitPriceMicros);
  if (!spec) return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN' };
  if (!Number.isSafeInteger(rate) || rate <= 0) return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN' };
  const durGiven = Number.isFinite(params.durationSec) ? Number(params.durationSec) : null;
  const seconds = durGiven !== null ? Math.max(1, Math.ceil(durGiven)) : spec.maxEstimateSeconds;
  if (!Number.isFinite(seconds) || seconds <= 0) return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN' };
  return { ok: true, quantity: seconds, unit: 'second', estimateMicros: seconds * rate };
}

/**
 * 结算：有供应商回传的 output_seconds 且知道有效每秒单价 → 按实际秒数×单价（四舍五入到微元），unverified:false；
 * 成功但没有用量、或失败/取消/超时后可能已计费 → 按预估保守结算 unverified:true。
 * @returns {{ok:true, quantity:number, unit:'second', settledMicros:number, unverified:boolean}}
 */
export function dshVideoSettle({ task = {}, outcome = 'success', providerUsage = null, estimateMicros } = {}) {
  const est = Number.isFinite(Number(estimateMicros)) ? Math.max(0, Math.round(Number(estimateMicros))) : Math.max(0, Math.round(Number(task?.estimateMicros) || 0));
  const rate = Number(providerUsage?.unitPriceMicros);
  const sec = Number(providerUsage?.outputSeconds ?? providerUsage?.seconds ?? providerUsage?.quantity);
  // 只要供应商明确回传了实际输出秒数且有效单价已知，就按实际结算（哪怕我方随后下载/落盘失败，也已产生费用）。
  if (providerUsage && Number.isFinite(sec) && sec > 0 && Number.isSafeInteger(rate) && rate > 0) {
    const q = Math.round(sec * 1000) / 1000;
    return { ok: true, quantity: q, unit: 'second', settledMicros: Math.ceil(q * rate - 1e-6), unverified: false };
  }
  if (providerUsage && Number.isFinite(sec) && sec > 0) {
    return { ok: true, quantity: Math.round(sec * 1000) / 1000, unit: 'second', settledMicros: est, unverified: true };
  }
  const estQty = Math.max(1, Math.round(Number(providerUsage?.estimatedSeconds ?? 0) || 0));
  return { ok: true, quantity: estQty, unit: 'second', settledMicros: est, unverified: true };
}

/** 统一的“发不出去/异常”错误。 */
export function dshError(code, message, hint = '', extra = {}) {
  const e = domainError(code, String(message || code).slice(0, 240), String(hint || '').slice(0, 240), extra.details);
  if (hint) e.hint = String(hint).slice(0, 240);
  if (extra.retryable !== undefined) e.retryable = Boolean(extra.retryable);
  Object.assign(e, extra);
  return e;
}
