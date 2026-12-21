/**
 * @file lib/capabilities/tool-api.js
 * @role P76-S2 统一入口 `home_capability` 的宿主回环接口：只认 x-capability-token + 回环 + 同源 + JSON。
 * @exports createCapabilityApiService, CAPABILITY_API_PREFIX
 * @note 仿 local-text-api/pet-api：独立前缀 `auth:'anonymous'`（MCP 子进程没有 DSH 会话 Cookie），
 *       由进程内随机令牌把关；发现文件写 `<DATA_HOME>/capabilities/host.json`（0600，仅运行时由宿主写）。
 *       请求体只接受 {action, args, session}；来源/额度/授权一律由宿主可信上下文推导，绝不从请求体读。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from '../http-guard.js';
import { makeError, errorEnvelope } from '../../../../src/capabilities/result.js';

export const CAPABILITY_API_PREFIX = '/dsh-genzai-sim-agi/capability-api';
const HOST_FILE_VERSION = 1;
const BODY_LIMIT = 5 * 1024 * 1024;
const ACTIONS = ['list', 'run', 'status', 'cancel'];

export function createCapabilityApiService({
  service, dataHome, currentDshUrl, pluginLog = () => {}, version = '', randomBytesImpl = randomBytes,
  scopeOf = () => 'main',
} = {}) {
  if (!service || !dataHome || typeof currentDshUrl !== 'function') throw new Error('createCapabilityApiService: 缺少 service/dataHome/currentDshUrl');
  const root = path.join(dataHome, 'capabilities');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  function token() { return tokenValue; }
  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: tokenValue,
      api: CAPABILITY_API_PREFIX,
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
      const tmp = `${hostFile}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      try { pluginLog('[capability-api] 写 host.json 失败：', String(error?.code || 'write_failed')); } catch {}
    }
  }
  function authOk(req) {
    const header = String(req.headers?.['x-capability-token'] ?? '');
    return Boolean(header) && safeEqual(header, tokenValue);
  }
  const bad = (code, message, hint) => errorEnvelope(makeError(code, { message, hint }));

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' }); return;
    }
    if (!authOk(req)) { json(res, 401, { ok: false, error: '能力服务令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' }); return; }
    const suffix = String(url?.pathname ?? '').slice(CAPABILITY_API_PREFIX.length) || '/';
    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'genzai-capability', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'POST' && suffix === '/invoke') {
      let body = null;
      try { body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}'); }
      catch { json(res, 400, bad('CAPABILITY_INVALID_ARGS', '请求体不是合法 JSON 或过大')); return; }
      if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, bad('CAPABILITY_INVALID_ARGS', '请求体必须是对象')); return; }
      for (const k of Object.keys(body)) {
        if (!['action', 'args', 'session'].includes(k)) { json(res, 400, bad('CAPABILITY_INVALID_ARGS', `回环请求不接受字段：${k}`)); return; }
      }
      const action = String(body.action ?? '');
      if (!ACTIONS.includes(action)) { json(res, 400, bad('CAPABILITY_INVALID_ARGS', 'action 必须是 list/run/status/cancel')); return; }
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : null;
      if (!args) { json(res, 400, bad('CAPABILITY_INVALID_ARGS', 'args 必须是对象')); return; }
      const scope = String(scopeOf(req) || 'main');
      const session = typeof body.session === 'string' && body.session.length <= 200 ? body.session : '';
      try {
        const result = await service.invoke(action, { ...args, action }, { scope, session });
        json(res, 200, result);
      } catch (error) {
        try { pluginLog('[capability-api] invoke 失败：', String(error?.code || 'CAPABILITY_INTERNAL')); } catch {}
        json(res, 200, bad('CAPABILITY_INTERNAL'));
      }
      return;
    }
    json(res, 404, { ok: false, error: `未知能力服务接口：${suffix}` });
    return;
  }

  return { prefix: CAPABILITY_API_PREFIX, handle, writeHostFile, hostFile, token };
}
