/**
 * @file src/mobile-delivery-tool.js
 * @role P56-R6b 角色工具 `home_mobile_send` 的宿主侧小客户端（读 host.json / 调手机交付接口）
 * @exports mobileDeliveryHostPath, readMobileDeliveryHost, requestMobileDelivery
 * @depends node:fs, node:path
 * @note 纯 IO 小模块：不记正文/路径；令牌只在本进程内存与请求头里出现。
 *       接口只接受动作（list/send/recent/status）+ 清单编号，**不接受路径参数**。
 * @ai 改这里前：① 不要加“传路径发送”；② 错误要带 code/hint 给模型；③ 不打印 host/token。
 */
import fs from 'node:fs';
import path from 'node:path';

export function mobileDeliveryHostPath(stateDir) {
  return path.join(String(stateDir || ''), 'mobile-api', 'host.json');
}

export function readMobileDeliveryHost(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(mobileDeliveryHostPath(stateDir), 'utf8'));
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

const ACTIONS = Object.freeze(['list', 'send', 'recent', 'status']);

/**
 * 调手机交付接口。`action` 只认 list/send/recent/status（其它按 list 处理）。
 * @param {{host:object, action?:string, item?:string, note?:string, fetchImpl?:Function}} input
 * @returns {Promise<object>} 接口的 JSON（ok:true + items/receipt/…）
 */
export async function requestMobileDelivery({
  host, action = 'list', item = '', note = '', fetchImpl = globalThis.fetch,
} = {}) {
  if (!host?.baseUrl || !host?.token || !host?.api) {
    throw errorWith(
      'MOBILE_DELIVERY_NOT_READY',
      '手机交付服务还没就绪',
      '重启 DSH 后会自动写 host.json；还不行就看电脑端「系统 → 手机端」网关是否开着',
    );
  }
  if (typeof fetchImpl !== 'function') throw errorWith('MOBILE_DELIVERY_FETCH', '本进程没有 fetch');
  const wanted = String(action ?? '').trim().toLowerCase();
  const name = ACTIONS.includes(wanted) ? wanted : 'list';
  const base = `${String(host.baseUrl).replace(/\/+$/, '')}${host.api}`;
  const init = name === 'status'
    ? { method: 'GET', headers: { 'x-mobile-token': host.token } }
    : {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mobile-token': host.token },
      body: JSON.stringify({ item: String(item ?? ''), note: String(note ?? '') }),
    };
  let res;
  try {
    res = await fetchImpl(`${base}/${name}`, init);
  } catch {
    throw errorWith('MOBILE_DELIVERY_OFFLINE', '连不上电脑上的手机交付接口', '确认 DSH 还在运行；重启 DSH 后会重写 host.json');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw errorWith(
      data?.code || `HTTP_${res.status}`,
      String(data?.error || `手机交付接口返回 ${res.status}`),
      String(data?.hint || ''),
    );
  }
  return data;
}
