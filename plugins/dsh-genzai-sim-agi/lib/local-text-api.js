/**
 * @file lib/local-text-api.js
 * @role 本地文字模型 → 角色的独立本地接口（P37）
 * @exports createLocalTextApiService
 * @note MCP 子进程没有 DSH 会话 Cookie，不能走设置页 API；这里仿 pet-api：
 *       独立前缀 + 只回环 + x-local-text-token；令牌写 state/local-text/host.json（0600）。
 *       只接收“一问一答”，不接管角色主对话，不记 prompt/输出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';

const API_PREFIX = '/dsh-genzai-sim-agi/local-text-api';
const HOST_FILE_VERSION = 1;
const BODY_LIMIT = 128 * 1024;
const MAX_TEXT = 6000;

export function createLocalTextApiService({
  service, stateDir, currentDshUrl, pluginLog = () => {}, version = '', randomBytesImpl = randomBytes,
} = {}) {
  if (!service || !stateDir || typeof currentDshUrl !== 'function') {
    throw new Error('createLocalTextApiService: 缺少 service/stateDir/currentDshUrl');
  }
  const root = path.join(stateDir, 'local-text');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  function token() {
    return tokenValue;
  }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: tokenValue,
      api: API_PREFIX,
      pluginVersion: String(version || ''),
      updatedAt: new Date().toISOString(),
    };
  }

  function writeHostFile(force = false) {
    const now = Date.now();
    if (!force && now - lastHostWrite < 5000) return;
    lastHostWrite = now;
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[local-text-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function authOk(req) {
    const header = String(req.headers?.['x-local-text-token'] ?? '');
    return Boolean(header) && safeEqual(header, tokenValue);
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' });
      return;
    }
    if (!authOk(req)) {
      json(res, 401, { ok: false, error: '本地文字令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }
    const suffix = String(url?.pathname ?? '').slice(API_PREFIX.length) || '/';
    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'genzai-local-text', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      json(res, 200, { ok: true, ...(await service.status()) });
      return;
    }
    if (req.method === 'POST' && suffix === '/complete') {
      let body = null;
      try { body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}'); }
      catch { json(res, 400, { ok: false, code: 'LOCAL_TEXT_BODY', error: '请求体不是合法 JSON' }); return; }
      const text = String(body?.text ?? '').trim();
      if (!text) { json(res, 400, { ok: false, code: 'LOCAL_TEXT_EMPTY_INPUT', error: 'text 不能为空' }); return; }
      if (text.length > MAX_TEXT) {
        json(res, 400, { ok: false, code: 'LOCAL_TEXT_TOO_LONG', error: `一次最多 ${MAX_TEXT} 字`, hint: '把内容拆短再交给本地模型' });
        return;
      }
      try {
        const result = await service.complete({
          source: body?.source,
          text,
          system: String(body?.system ?? '').slice(0, 2000),
          maxTokens: Number(body?.maxTokens) || 256,
        });
        json(res, 200, {
          ok: true, text: result.text, model: result.model, ms: result.ms, usage: result.usage,
        });
      } catch (error) {
        json(res, 200, {
          ok: false,
          code: error?.code || 'LOCAL_TEXT_FAILED',
          error: String(error?.message ?? error).slice(0, 400),
          hint: String(error?.hint ?? '').slice(0, 400),
          ...(Number(error?.retryAfterMs) > 0 ? { retryAfterMs: Number(error.retryAfterMs) } : {}),
        });
      }
      return;
    }
    json(res, 404, { ok: false, error: `未知本地文字接口：${suffix}` });
  }

  return { prefix: API_PREFIX, handle, writeHostFile, hostFile, token };
}
