/**
 * @file src/pet-eye-tool.js
 * @role P67-S3：`home_eye` 的宿主侧小客户端（读 host.json / 调 /pet-api/eye/summary|shot）
 * @exports requestEye, EYE_ACTIONS
 * @note 纯 IO 小模块：令牌只在本进程内存与请求头里出现；不记标题/OCR 原文。
 *       `shot` 只接收宿主已打码的图；原图不经过这里。
 */
export const EYE_ACTIONS = Object.freeze(['summary', 'shot']);

function errorWith(code, message, hint = '') {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  return error;
}

/**
 * BE-41（P69-S2）：超时/网络错误翻成 code/error/hint；pet-api 挂起时不再无限等。
 */
function transportError(error) {
  const name = String(error?.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') {
    return errorWith('PET_TOOL_TIMEOUT', '桌宠眼睛接口没有回应（超时）', '看看桌宠是不是卡住了；到「桌宠」页重启 ta，或重启 DSH');
  }
  return errorWith(
    'PET_TOOL_FETCH_FAILED',
    `连不上桌宠眼睛接口：${String(error?.message ?? error).slice(0, 80)}`,
    '确认桌宠进程还在；到「桌宠」页重启 ta',
  );
}

/**
 * 调 pet-api 的 `home_eye` 动作；失败时把宿主的 code/hint 原样抛给模型。
 * @param {{host?:object, action?:string, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:true, action:'summary', text:string, remaining:number}|
 *                   {ok:true, action:'shot', text:string, mode:string, degraded:boolean,
 *                    maskedCount:number, image:{mimeType:string,data:string}|null, remaining:number}>}
 */
export async function requestEye({ host, action = '', timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const name = String(action || '').trim().toLowerCase();
  if (!EYE_ACTIONS.includes(name)) {
    throw errorWith('PET_EYE_ACTION', `未知动作：${name || '（空）'}`, 'summary/shot');
  }
  if (!host?.baseUrl || !host?.token || !host?.api) {
    throw errorWith('PET_NOT_READY', '桌宠服务还没就绪', '重启 DSH 后会自动写 host.json；先到「桌宠」页确认 ta 装了');
  }
  if (typeof fetchImpl !== 'function') throw errorWith('PET_FETCH', '本进程没有 fetch');
  const url = `${String(host.baseUrl).replace(/\/+$/, '')}${String(host.api)}/eye/${name}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pet-token': host.token },
      body: '{}',
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)),
    });
  } catch (error) {
    throw transportError(error);
  }
  let data = {};
  try {
    data = await res.json();
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw transportError(error);
    data = {};
  }
  if (!res.ok || data?.ok === false) {
    throw errorWith(
      String(data?.code || `HTTP_${res.status}`),
      String(data?.error || `桌宠眼睛接口返回 ${res.status}`),
      String(data?.hint || ''),
    );
  }
  if (name === 'summary') {
    return {
      ok: true,
      action: 'summary',
      text: String(data?.text || ''),
      remaining: Math.max(0, Number(data?.remaining) || 0),
    };
  }
  const image = data?.image && typeof data.image === 'object' && data.image.data && data.image.mimeType
    ? { mimeType: String(data.image.mimeType), data: String(data.image.data) }
    : null;
  return {
    ok: true,
    action: 'shot',
    text: String(data?.text || ''),
    mode: String(data?.mode || ''),
    degraded: data?.degraded === true,
    maskedCount: Math.max(0, Number(data?.maskedCount) || 0),
    image,
    remaining: Math.max(0, Number(data?.remaining) || 0),
  };
}
