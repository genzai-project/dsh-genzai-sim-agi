/**
 * @file src/local-text-tool.js
 * @role P37 角色工具 home_local_text 的宿主侧小客户端（读 host.json / 调本地接口）
 * @exports localTextHostPath, readLocalTextHost, requestLocalText
 * @note 纯 IO 小模块：不记 prompt/输出；令牌只在本进程内存与请求头里出现。
 */
import fs from 'node:fs';
import path from 'node:path';

export function localTextHostPath(stateDir) {
  return path.join(String(stateDir || ''), 'local-text', 'host.json');
}

export function readLocalTextHost(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(localTextHostPath(stateDir), 'utf8'));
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

export async function requestLocalText({ host, scope = 'main', text, maxTokens = 256, fetchImpl = globalThis.fetch } = {}) {
  if (!host?.baseUrl || !host?.token || !host?.api) {
    throw errorWith('LOCAL_TEXT_NOT_READY', '本地文字服务还没就绪', '重启 DSH 后会自动写 host.json，或到「文字」页点「启动服务」');
  }
  if (typeof fetchImpl !== 'function') throw errorWith('LOCAL_TEXT_FETCH', '本进程没有 fetch');
  const res = await fetchImpl(`${String(host.baseUrl).replace(/\/+$/, '')}${host.api}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-local-text-token': host.token },
    body: JSON.stringify({ source: scope, text, maxTokens }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw errorWith(
      data?.code || `HTTP_${res.status}`,
      String(data?.error || `本地接口返回 ${res.status}`),
      String(data?.hint || ''),
    );
  }
  return { text: String(data.text || ''), model: String(data.model || ''), ms: Number(data.ms) || 0 };
}
