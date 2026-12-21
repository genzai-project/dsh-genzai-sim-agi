/**
 * @file src/pet-tool.js
 * @role P66-S6/P67-S4：home_pet 的宿主侧小客户端（读 host.json / 调 /pet-api 动作路由）
 * @exports petHostPath, readPetHost, requestPet, HOME_PET_ACTION_NAMES
 * @note 纯 IO 小模块：令牌只在本进程内存与请求头里出现；不记正文/图片内容。
 */
import fs from 'node:fs';
import path from 'node:path';

export function petHostPath(stateDir) {
  return path.join(String(stateDir || ''), 'pet', 'host.json');
}

export function readPetHost(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(petHostPath(stateDir), 'utf8'));
  } catch {
    return null;
  }
}

function errorWith(code, message, hint = '') {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  return error;
}

/**
 * BE-41（P69-S2）：把超时/网络错误翻成模型能读的 code/error/hint。
 * pet-api 挂起时不再无限等（AbortSignal.timeout 兜底）。
 */
function transportError(error, fallbackCode = 'PET_TOOL_FETCH_FAILED') {
  const name = String(error?.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') {
    return errorWith('PET_TOOL_TIMEOUT', '桌宠接口没有回应（超时）', '看看桌宠是不是卡住了；到「桌宠」页重启 ta，或重启 DSH');
  }
  return errorWith(
    fallbackCode,
    `连不上桌宠接口：${String(error?.message ?? error).slice(0, 80)}`,
    '确认桌宠进程还在；到「桌宠」页重启 ta',
  );
}

/** 每个动作走哪条路由；移动/表演/表情/自拍/状态是 P67-S4 新加的。 */
const ENDPOINTS = Object.freeze({
  say: '/say',
  act: '/act',
  quiet: '/quiet',
  look: '/look',
  come: '/move',
  back: '/move',
  stand: '/move',
  hide: '/move',
  show: '/move',
  follow: '/move',
  pose: '/pose',
  expression: '/expression',
  selfie: '/selfie',
  status: '/status',
  // P71-S5：切形态（pro/flash/whale/human）。
  form: '/form',
  // P71-S9：主循环回报电脑任务进度/结果（home_pet action=computer）。
  computer: '/computer/report',
});

export const HOME_PET_ACTION_NAMES = Object.freeze(Object.keys(ENDPOINTS));

/**
 * 调 pet-api 的 home_pet 动作；失败时把宿主的 code/hint 原样抛给模型。
 * @param {{host?:object, action?:string, text?:string, motion?:string, expression?:string,
 *   seconds?:number, form?:string, taskState?:string, totalSteps?:number, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:true, action:string, remaining:number, text?:string,
 *   image?:{mimeType:string,data:string}|null, width?:number, height?:number}>}
 */
export async function requestPet({ host, action = '', text = '', motion = '', expression = '', seconds = 0, form = '', taskState = '', totalSteps = 0, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const name = String(action || '').trim().toLowerCase();
  const endpoint = ENDPOINTS[name];
  if (!endpoint) throw errorWith('PET_ACTION', `未知动作：${name || '（空）'}`, HOME_PET_ACTION_NAMES.join('/'));
  if (!host?.baseUrl || !host?.token || !host?.api) {
    throw errorWith('PET_NOT_READY', '桌宠服务还没就绪', '重启 DSH 后会自动写 host.json；先到「桌宠」页确认 ta 装了');
  }
  if (typeof fetchImpl !== 'function') throw errorWith('PET_FETCH', '本进程没有 fetch');
  const body = {
    source: 'main',
    ...(name === 'say' || name === 'look' ? { text: String(text ?? '').slice(0, 120) } : {}),
    // P72-S2：motion 放宽到 64 字符（route:<id>/pose:<id>/chain:<旧别名>）；旧动作名/旧 chain: 原样兼容。
    ...(name === 'act' || name === 'pose' ? { motion: String(motion ?? '').slice(0, 64), seconds: Number(seconds) || 3 } : {}),
    ...(name === 'expression' ? { expression: String(expression ?? '').slice(0, 24), seconds: Number(seconds) || 4 } : {}),
    ...(name === 'form' ? { form: String(form ?? '').slice(0, 16) } : {}),
    ...(name === 'computer' ? {
      taskState: String(taskState ?? '').slice(0, 16),
      ...(Number(totalSteps) > 0 ? { totalSteps: Math.min(50, Math.max(1, Math.round(Number(totalSteps)))) } : {}),
      ...(String(text ?? '').trim() ? { text: String(text ?? '').slice(0, 120) } : {}),
    } : {}),
    ...(name === 'follow' ? { seconds: Number(seconds) || 30 } : {}),
    ...(['come', 'back', 'stand', 'hide', 'show', 'follow'].includes(name) ? { to: name } : {}),
  };
  const url = `${String(host.baseUrl).replace(/\/+$/, '')}${String(host.api)}${endpoint}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pet-token': host.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)),
    });
  } catch (error) {
    throw transportError(error);
  }
  let data = {};
  try {
    data = await res.json();
  } catch (error) {
    // 头回来了但 body 被超时/中断：按超时处理，不假装收到空对象。
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw transportError(error);
    data = {};
  }
  if (!res.ok || data?.ok === false) {
    throw errorWith(
      String(data?.code || `HTTP_${res.status}`),
      String(data?.error || `桌宠接口返回 ${res.status}`),
      String(data?.hint || ''),
    );
  }
  const image = data?.image && typeof data.image === 'object' && data.image.data && data.image.mimeType
    ? { mimeType: String(data.image.mimeType), data: String(data.image.data) }
    : null;
  return {
    ok: true,
    action: String(data?.action || name),
    remaining: Math.max(0, Number(data?.remaining) || 0),
    ...(typeof data?.text === 'string' && data.text ? { text: data.text } : {}),
    ...(typeof data?.backend === 'string' && data.backend ? { backend: data.backend } : {}),
    ...(typeof data?.mode === 'string' && data.mode ? { mode: data.mode } : {}),
    ...(data?.degraded === true ? { degraded: true } : {}),
    ...(typeof data?.expression === 'string' && data.expression ? { expression: data.expression } : {}),
    ...(data?.task && typeof data.task === 'object' ? { task: data.task } : {}),
    ...(typeof data?.taskState === 'string' && data.taskState ? { taskState: data.taskState } : {}),
    ...(image ? { image, width: Math.max(0, Number(data.width) || 0), height: Math.max(0, Number(data.height) || 0) } : {}),
  };
}
