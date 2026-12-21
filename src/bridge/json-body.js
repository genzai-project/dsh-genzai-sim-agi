/**
 * @file src/bridge/json-body.js
 * @role POST 请求体解析的统一入口：非法 JSON 一律 400（不让 JSON.parse 抛 500）。
 * @exports readJsonObject, invalidJsonError
 * @note 兼容两种 readBody：插件路由返回 JSON 字符串，桥接路由返回已解析对象。
 */

export function invalidJsonError(cause) {
  const error = new Error('请求体不是合法 JSON');
  error.statusCode = 400;
  error.code = 'INVALID_JSON';
  error.hint = 'POST 请求体必须是 JSON 对象；刷新页面后重试';
  error.cause = cause;
  return error;
}

/**
 * @param {(req:any, options?:any)=>Promise<any>|any} readBody
 * @param {any} req
 * @param {any} [options] 传给 readBody 的可选参数（如 limit）
 * @returns {Promise<object>} 空 body → {}
 * @throws {Error & {statusCode:400, code:'INVALID_JSON'}}
 */
export async function readJsonObject(readBody, req, options) {
  const raw = await readBody(req, options);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw ?? '').trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw invalidJsonError(cause);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidJsonError(new Error('请求体必须是 JSON 对象'));
  }
  return parsed;
}
