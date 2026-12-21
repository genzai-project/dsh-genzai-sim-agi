/**
 * @file src/bridge/http-kit.js
 * @role 桥接 HTTP 工具：JSON 响应 + 请求体读取
 * @exports sendJsonResponse, readJsonBody
 * @depends ./http-security.js
 * @note 行为必须与旧 bridge.js 内联实现一致：1MB、30s、空 body={}、非法 JSON/数组 400。
 */
import { SECURITY_HEADERS } from './http-security.js';

/**
 * NF-10：5xx 回给客户端前清掉内部细节，但保留可行动的业务原因。
 *
 * 为什么不是一律回「服务器内部错误」：发送类接口的 5xx 原因（`gateway down`、
 * `发送频率超限`、OneBot retcode）正是模型/操作者需要的下一步依据；全切掉会让
 * 「为什么没发出去」永远不可见。真正该藏的是本机路径、堆栈、内部模块名。
 * 完整原文由调用方先写日志（state/bridge.log），这里只处理响应那一份。
 */
export function redactServerErrorMessage(value, maxLen = 300) {
  let text = String(value ?? '');
  if (!text) return '';
  // 多行/堆栈：客户端只要第一行的原因，堆栈只进日志。
  text = text.split(/\r?\n/)[0];
  // 带引号的 Windows 路径（允许空格）：Node 的 fs 错误基本都是 `open 'C:\a b\x'`。
  text = text.replace(/'([A-Za-z]:[\\/][^']*)'/g, "'<路径>'");
  text = text.replace(/"([A-Za-z]:[\\/][^"]*)"/g, '"<路径>"');
  // UNC / 扩展前缀路径。
  text = text.replace(/\\\\[^\s"'<>|]+/g, '<路径>');
  // 不带引号的 Windows 路径（到空白或引号为止）。
  text = text.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '<路径>');
  text = text.replace(/file:\/\/\/[^\s"'<>|]+/gi, '<路径>');
  text = text.replace(/node:internal[^\s)]*/g, '<内部模块>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) text = `${text.slice(0, maxLen)}…`;
  // 清完只剩占位符/标点（说明原文几乎全是路径）→ 交给调用方回通用文案。
  const meaningful = text.replace(/<路径>|<内部模块>/g, '').trim();
  return /[\p{L}\p{N}]/u.test(meaningful) ? text : '';
}

export function sendJsonResponse(res, obj, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj, null, 2));
}

export function readJsonBody(req, { limit = 1_000_000, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const MAX_BODY_BYTES = limit;
    const chunks = [];
    let total = 0;
    let settled = false;
    let bodyTimer = null;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      if (bodyTimer) clearTimeout(bodyTimer);
      const err = new Error(message);
      err.statusCode = status;
      reject(err);
    };
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (bodyTimer) clearTimeout(bodyTimer);
      resolve(val);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      fail(413, '请求体过大（超过 1MB）');
      return;
    }
    bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), timeoutMs);
    req.on('data', (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        req.pause();
        fail(413, '请求体过大（超过 1MB）');
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data.trim()) { done({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(400, '请求体必须是 JSON 对象');
        return;
      }
      done(parsed);
    });
    req.on('error', () => fail(400, '请求体读取失败'));
    req.on('aborted', () => fail(400, '请求体读取中断'));
  });
}
