/**
 * @file lib/paint-api.js
 * @role 画画 → 角色的独立本地接口（P38）：MCP 子进程没有 DSH 会话 Cookie，走这里
 * @exports createPaintApiService
 * @note 仿 local-text-api：独立前缀 + 只回环 + x-paint-token；令牌写 state/paint/host.json（0600）。
 *       只接画画任务，不接角色主对话；不把 prompt/输出写日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';
import { compactPaintStatus } from '../../../src/paint-status-view.js';

const API_PREFIX = '/dsh-genzai-sim-agi/paint-api';
const HOST_FILE_VERSION = 1;
const BODY_LIMIT = 256 * 1024;

export function createPaintApiService({
  service, stateDir, currentDshUrl, pluginLog = () => {}, version = '', randomBytesImpl = randomBytes,
  // P58-R12：按 commandId 反查是哪个角色派的单（宿主注入；不给 = 当前角色）。
  resolveCommandOwner = null,
  // P59-R14：paint_status 按调用者角色回自己的队列（画画会话串行，当前会话归属即调用者）。
  resolveStatusOwner = null,
} = {}) {
  if (!service || !stateDir || typeof currentDshUrl !== 'function') {
    throw new Error('createPaintApiService: 缺少 service/stateDir/currentDshUrl');
  }
  const root = path.join(stateDir, 'paint');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  function token() { return tokenValue; }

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
      pluginLog('[paint-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function authOk(req) {
    const header = String(req.headers?.['x-paint-token'] ?? '');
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
      json(res, 401, { ok: false, error: '画画本地令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }
    const suffix = String(url?.pathname ?? '').slice(API_PREFIX.length) || '/';
    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'genzai-paint', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      try {
        // P59-R14：画画会话一次只跑一个角色；宿主把当前会话归属注入这里，
        // 于是 paint_status 只看到「自己的队列」，不会把别的角色的单算成自己的。
        let ownerId = '';
        try { ownerId = String(typeof resolveStatusOwner === 'function' ? (resolveStatusOwner() || '') : '').trim(); } catch { ownerId = ''; }
        const full = await service.status({ force: true, characterId: ownerId });
        // P39-R4：MCP 默认看摘要；画画页/排障用 ?view=full 拿全量。
        const view = String(url?.searchParams?.get('view') || '').toLowerCase();
        json(res, 200, view === 'full' ? { ok: true, ...full } : { ok: true, ...compactPaintStatus(full) });
      } catch (error) {
        json(res, 200, { ok: false, code: error?.code || 'PAINT_STATUS', error: String(error?.message ?? error).slice(0, 400), hint: String(error?.hint ?? '').slice(0, 400) });
      }
      return;
    }
    if (req.method === 'POST' && suffix === '/generate') {
      let body = null;
      try { body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}'); }
      catch { json(res, 400, { ok: false, code: 'PAINT_BODY', error: '请求体不是合法 JSON' }); return; }
      // P58-R12：任务归属只由宿主按 commandId 反查（MCP 的 body 不可信，不接受自带角色）。
      let owner = null;
      try {
        if (body?.commandId && typeof resolveCommandOwner === 'function') owner = resolveCommandOwner(String(body.commandId));
      } catch { owner = null; }
      try {
        const result = await service.generate({
          kind: body?.kind,
          engine: body?.engine,
          prompt: body?.prompt,
          model: body?.model,
          mode: body?.mode,
          images: body?.images,
          mask: body?.mask,
          negative: body?.negative,
          style: body?.style,
          size: body?.size,
          count: body?.count,
          seed: body?.seed,
          scale: body?.scale,
          seconds: body?.seconds,
          instrumental: body?.instrumental,
          lyrics: body?.lyrics,
          duration: body?.duration,
          bpm: body?.bpm,
          language: body?.language,
          keyscale: body?.keyscale,
          gender: body?.gender,
          precision: body?.precision,
          params: body?.params,
          outpaint: body?.outpaint,
          angle: body?.angle,
          autoUpscale: body?.autoUpscale,
          commandId: body?.commandId,
          characterId: String(owner?.characterId ?? '').slice(0, 80),
          characterName: String(owner?.characterName ?? '').slice(0, 80),
        });
        json(res, 200, { ok: true, ...result });
      } catch (error) {
        json(res, 200, {
          ok: false,
          code: error?.code || 'PAINT_FAILED',
          error: String(error?.message ?? error).slice(0, 500),
          hint: String(error?.hint ?? '').slice(0, 500),
          ...(Number(error?.retryAfterMs) > 0 ? { retryAfterMs: Number(error.retryAfterMs) } : {}),
        });
      }
      return;
    }
    json(res, 404, { ok: false, error: `未知画画接口：${suffix}` });
  }

  return { prefix: API_PREFIX, handle, writeHostFile, hostFile, token };
}
